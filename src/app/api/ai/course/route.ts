import { generateText, generateObject } from 'ai'
import { z } from 'zod'
import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { getModel, getDefaultProvider } from '@/lib/ai/providers'
import { COURSE_SYSTEM, getCoursePrompt, QUIZ_SYSTEM, getQuizPrompt } from '@/lib/ai/prompts'
import { isRecentTopic, searchWeb, formatSearchContext } from '@/lib/search'
import type { AIProvider, CourseContent, Quiz } from '@/types'

// Structured-output schemas mirroring the CourseContent contract that the
// validation below (and every downstream consumer) already expects.
// NOTE: no min-length/min-items constraints — provider structured-output
// modes reject them; non-emptiness is enforced by the route's own
// validation below, exactly as it was for free-text JSON. Two variants
// because the providers' structured modes accept different shapes:
// Anthropic's output_format takes optional fields as-is, while OpenAI's
// strict mode requires every key present (optionals become nullable).
const courseContentSchema = z.object({
  title: z.string().optional(),
  sections: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      content: z.string(),
      example: z.string().optional(),
      estimatedMinutes: z.number(),
    })
  ),
  totalEstimatedMinutes: z.number(),
})
const courseContentSchemaStrict = z.object({
  title: z.string().nullable(),
  sections: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      content: z.string(),
      example: z.string().nullable(),
      estimatedMinutes: z.number(),
    })
  ),
  totalEstimatedMinutes: z.number(),
})

export async function POST(request: Request) {
  try {
    // Verify user is authenticated
    const supabase = await createClient()
    const { data: { user } } = await supabase.auth.getUser()

    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const { topic, provider, questionId } = await request.json() as {
      topic: string
      provider?: AIProvider
      questionId?: string
    }

    if (!topic) {
      return NextResponse.json(
        { error: 'Topic is required' },
        { status: 400 }
      )
    }

    const selectedProvider = provider || getDefaultProvider()
    const model = getModel(selectedProvider)

    console.log('[API/Course] Generating for:', { topic })

    // Fetch web search context for recent/current event topics
    let searchContext: string | undefined
    if (isRecentTopic(topic)) {
      console.log('[API/Course] Recent topic detected, fetching web search context')
      const searchResponse = await searchWeb(topic)
      if (searchResponse) {
        searchContext = formatSearchContext(searchResponse)
        console.log('[API/Course] Search context ready, length:', searchContext.length)
      }
    }

    // Generate course content via structured output: the provider enforces
    // the CourseContent schema instead of free-text JSON + regex extraction
    // (which failed near-deterministically on Sonnet 5.5), and an explicit
    // generous maxOutputTokens keeps long courses from truncating. On a
    // generation/validation failure we regenerate once before giving up.
    let content: CourseContent | null = null
    let lastValidationError: unknown = null
    for (let attempt = 1; attempt <= 2 && !content; attempt++) {
      try {
        let raw: {
          title?: string | null
          sections: Array<{
            id: string
            title: string
            content: string
            example?: string | null
            estimatedMinutes: number
          }>
          totalEstimatedMinutes: number
        }
        if (selectedProvider === 'openai') {
          const { object } = await generateObject({
            model,
            schema: courseContentSchemaStrict,
            system: COURSE_SYSTEM,
            prompt: getCoursePrompt(topic, searchContext),
            maxOutputTokens: 16000,
          })
          raw = object
        } else {
          const { object } = await generateObject({
            model,
            schema: courseContentSchema,
            system: COURSE_SYSTEM,
            prompt: getCoursePrompt(topic, searchContext),
            maxOutputTokens: 16000,
            // claude-sonnet-5-5 rejects forced tool choice ("tool_choice:
            // type \"tool\" and \"any\" are not supported for this model"),
            // which is the SDK's default object mode for Anthropic.
            // outputFormat uses the model's native structured outputs.
            providerOptions: {
              anthropic: { structuredOutputMode: 'outputFormat' },
            },
          })
          raw = object
        }

        const parsed: CourseContent = {
          title: raw.title ?? undefined,
          sections: raw.sections.map((s) => ({
            id: s.id,
            title: s.title,
            content: s.content,
            example: s.example ?? undefined,
            estimatedMinutes: s.estimatedMinutes,
          })),
          totalEstimatedMinutes: raw.totalEstimatedMinutes,
          generatedAt: new Date().toISOString(),
        }

        console.log('[API/Course] Parsed content sections:', parsed.sections?.length || 0)

        // Validate that sections exist and are properly formatted
        if (!parsed.sections || !Array.isArray(parsed.sections) || parsed.sections.length === 0) {
          console.error('[API/Course] Invalid sections in parsed content:', JSON.stringify(parsed).substring(0, 500))
          throw new Error('Generated course has no sections')
        }

        // Validate each section has required fields
        for (const section of parsed.sections) {
          if (!section.id || !section.title || !section.content) {
            console.error('[API/Course] Section missing required fields:', section)
            throw new Error('Generated course has malformed sections')
          }
        }

        content = parsed
      } catch (generationError) {
        lastValidationError = generationError
        console.error(`[API/Course] Attempt ${attempt} failed to produce valid course content:`, generationError)
      }
    }

    if (!content) {
      console.error('[API/Course] Failed to generate valid course content after retry:', lastValidationError)
      return NextResponse.json(
        {
          error: 'Failed to generate valid course content',
          // TEMP-DIAG (revert): surface the underlying generation error
          detail: String(
            (lastValidationError as { message?: unknown })?.message ?? lastValidationError
          ).slice(0, 800),
        },
        { status: 500 }
      )
    }

    // Generate quiz along with course content
    console.log('[API/Course] Generating quiz for topic:', topic)
    let quizQuestions: Quiz | null = null
    try {
      const sectionSummary = content.sections
        .map(s => `${s.title}: ${s.content.substring(0, 300)}...`)
        .join('\n\n')

      const { text: quizText } = await generateText({
        model,
        system: QUIZ_SYSTEM,
        prompt: getQuizPrompt(topic, sectionSummary),
      })

      const quizJsonMatch = quizText.match(/\{[\s\S]*\}/)
      if (quizJsonMatch) {
        quizQuestions = JSON.parse(quizJsonMatch[0])
        console.log('[API/Course] Quiz generated with', quizQuestions?.questions?.length || 0, 'questions')
      }
    } catch (quizError) {
      // Quiz generation is non-critical, log and continue
      console.error('[API/Course] Failed to generate quiz (non-critical):', quizError)
    }

    // Save course to course_catalog (unified table for all courses)
    // Use the AI-generated title if available, otherwise fall back to raw topic
    const courseTitle = content.title || topic
    const totalSections = content.sections?.length || 0

    console.log('[API/Course] Using title:', courseTitle)

    const { data: catalogCourse, error: insertError } = await supabase
      .from('course_catalog')
      .insert({
        topic: courseTitle,
        source: 'generated',
        creator_type: 'user',
        creator_id: user.id,
        content,
        quiz_questions: quizQuestions || { questions: [] },
        estimated_minutes: 15,
        section_count: totalSections,
        ai_provider: selectedProvider,
        is_published: true,
        is_vetted: false,
      })
      .select()
      .single()

    if (insertError) {
      console.error('Failed to save course to catalog:', insertError)
      return NextResponse.json(
        { error: 'Failed to save course' },
        { status: 500 }
      )
    }

    // Create user_course_progress record so course appears in "My Courses"
    const { error: progressError } = await supabase
      .from('user_course_progress')
      .insert({
        user_id: user.id,
        catalog_course_id: catalogCourse.id,
        status: 'in_progress',
        current_section_index: 0,
        current_section: content.sections?.[0]?.id || null,
        total_sections: totalSections,
        sections_completed: [],
        started_at: new Date().toISOString(),
      })

    if (progressError) {
      console.error('Failed to create course progress:', progressError)
      // Don't fail the request, course was still created
    }

    // If this course was generated from a question, link them
    if (questionId) {
      const { error: linkError } = await supabase
        .from('user_questions')
        .update({ course_id: catalogCourse.id })
        .eq('id', questionId)
        .eq('user_id', user.id)

      if (linkError) {
        console.error('Failed to link question to course:', linkError)
        // Don't fail the request, course was still created
      }
    }

    return NextResponse.json({
      courseId: catalogCourse.id,
      content,
    })
  } catch (error) {
    console.error('Course generation error:', error)
    return NextResponse.json(
      { error: 'Failed to generate course' },
      { status: 500 }
    )
  }
}

import anthropicDark from '@web/assets/providers/anthropic-dark.svg'
import anthropicLight from '@web/assets/providers/anthropic-light.svg'
import antigravity from '@web/assets/providers/antigravity.svg'
import githubDark from '@web/assets/providers/github-dark.svg'
import githubLight from '@web/assets/providers/github-light.svg'
import openaiDark from '@web/assets/providers/openai-dark.svg'
import openaiLight from '@web/assets/providers/openai-light.svg'
import type { AgentHarness, LlmProvider } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { Waypoints } from 'lucide-react'

interface ProviderIconProps {
  readonly harness: AgentHarness
  /** Tailwind size utility, `size-4` by default. */
  readonly className?: string
}

/** Official brand marks, used as shipped (never redrawn or recolored). Anthropic and OpenAI swap light / dark variants by theme. */
export function ProviderIcon({ harness, className = 'size-4' }: ProviderIconProps) {
  const base = cn('shrink-0 object-contain', className)
  if (harness === 'claude-code') {
    return (
      <>
        <img src={anthropicLight} alt='' aria-hidden='true' className={cn(base, 'dark:hidden')} />
        <img src={anthropicDark} alt='' aria-hidden='true' className={cn(base, 'hidden dark:block')} />
      </>
    )
  }
  if (harness === 'antigravity') return <img src={antigravity} alt='' aria-hidden='true' className={base} />
  if (harness === 'codex') {
    return (
      <>
        <img src={openaiLight} alt='' aria-hidden='true' className={cn(base, 'dark:hidden')} />
        <img src={openaiDark} alt='' aria-hidden='true' className={cn(base, 'hidden dark:block')} />
      </>
    )
  }
  return <Waypoints aria-hidden='true' className={cn(base, 'text-muted-foreground')} />
}

/** Official GitHub mark, light / dark variants swapped by theme. */
export function GitHubIcon({ className = 'size-4' }: { readonly className?: string }) {
  const base = cn('shrink-0 object-contain', className)
  return (
    <>
      <img src={githubLight} alt='' aria-hidden='true' className={cn(base, 'dark:hidden')} />
      <img src={githubDark} alt='' aria-hidden='true' className={cn(base, 'hidden dark:block')} />
    </>
  )
}

/** Picks the brand to show: the model name wins (a gateway may serve any vendor's model), then an explicit harness, then the provider. */
export function inferHarness(model: string | undefined, provider?: LlmProvider, explicit?: AgentHarness): AgentHarness {
  if (model !== undefined) {
    const lower = model.toLowerCase()
    if (lower.includes('claude')) return 'claude-code'
    if (/^(gpt|o1|o3|o4|chatgpt)/.test(lower) || lower.includes('codex')) return 'codex'
    if (lower.includes('gemini') || lower.includes('gemma')) return 'antigravity'
  }
  if (explicit !== undefined && explicit !== 'custom') return explicit
  if (provider === 'anthropic') return 'claude-code'
  if (provider === 'openai') return 'codex'
  if (provider === 'google') return 'antigravity'
  return 'custom'
}

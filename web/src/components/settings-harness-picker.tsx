import { ProviderIcon } from '@web/components/provider-icon'
import { HARNESSES, type RoleName } from '@web/components/settings-form'
import { ToggleGroup, ToggleGroupItem } from '@web/components/ui/toggle-group'
import type { AgentHarness } from '@web/lib/types'
import { cn } from '@web/lib/utils'

/** Radix single toggle groups treat `''` as "nothing pressed", so `自動` travels as a sentinel. */
const AUTO_ITEM = '__auto__'

/** End-user names: the gateway harness reads as `その他`. */
const HARNESS_LABEL: Readonly<Record<AgentHarness, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  custom: 'その他'
}

const isHarness = (value: string): value is AgentHarness => HARNESSES.some((harness) => harness.value === value)

interface HarnessPickerProps {
  readonly role: RoleName
  readonly value: AgentHarness | ''
  readonly disabled: boolean
  readonly onPick: (harness: AgentHarness | '') => void
}

/** Flat underline tab bar of agent brands (official marks), drawn straight on the canvas. */
export function HarnessPicker({ role, value, disabled, onPick }: HarnessPickerProps) {
  return (
    <ToggleGroup
      type='single'
      aria-label={`${role} のエージェント`}
      value={value === '' ? AUTO_ITEM : value}
      disabled={disabled}
      className={cn(
        'flex h-auto w-full flex-wrap gap-x-1 divide-x-0 overflow-visible rounded-none border-0 border-b border-border bg-transparent',
        disabled && 'opacity-55'
      )}
      onValueChange={(next) => {
        if (next === '') return
        onPick(isHarness(next) ? next : '')
      }}
    >
      {HARNESSES.map((harness) => (
        <ToggleGroupItem
          key={harness.value}
          value={harness.value}
          className='-mb-px h-10 gap-2 rounded-none border-b-2 border-transparent px-3 text-sm font-normal hover:bg-transparent data-[state=on]:border-primary data-[state=on]:bg-transparent data-[state=on]:font-medium data-[state=on]:hover:bg-transparent'
        >
          <ProviderIcon harness={harness.value} />
          {HARNESS_LABEL[harness.value]}
        </ToggleGroupItem>
      ))}
      <ToggleGroupItem
        value={AUTO_ITEM}
        className='-mb-px h-10 rounded-none border-b-2 border-transparent px-3 text-[13px] font-normal hover:bg-transparent data-[state=on]:border-primary data-[state=on]:bg-transparent data-[state=on]:text-foreground data-[state=on]:hover:bg-transparent'
      >
        自動
      </ToggleGroupItem>
    </ToggleGroup>
  )
}

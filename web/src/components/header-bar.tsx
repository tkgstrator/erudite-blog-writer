import { Button } from '@web/components/ui/button'
import { TabsList, TabsTrigger } from '@web/components/ui/tabs'
import { useTheme } from '@web/lib/theme'
import type { AuthCheckResponse } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { ArrowUpRight, LogOut, Moon, Sun } from 'lucide-react'

export type WorkspaceTab = 'drafts' | 'commits' | 'jobs' | 'settings'

const NAV: readonly { readonly value: WorkspaceTab; readonly label: string; readonly title: string }[] = [
  { value: 'drafts', label: '下書き', title: '下書きの推敲とプレビュー' },
  { value: 'commits', label: 'コミット', title: '未執筆のコミットから記事を作成' },
  { value: 'jobs', label: 'キュー', title: 'ジョブキューとリプレイ' },
  { value: 'settings', label: '設定', title: 'LLM エージェントと対象リポジトリの設定' }
]

interface HeaderBarProps {
  readonly info: AuthCheckResponse
  readonly onLogout: () => void
}

/** The wordmark, shared by the masthead and the login gate. */
export function Wordmark({ className }: { readonly className?: string }) {
  return (
    <span className={className}>
      Blog<span className='text-primary-ink'>Writer</span>
    </span>
  )
}

export function ThemeToggle() {
  const { theme, toggleTheme } = useTheme()
  const label = theme === 'dark' ? 'ライトモードに切り替え' : 'ダークモードに切り替え'
  return (
    <Button type='button' variant='ghost' size='icon-sm' aria-label={label} title={label} onClick={toggleTheme}>
      {theme === 'dark' ? <Sun /> : <Moon />}
    </Button>
  )
}

/** Workspace navigation (Radix tabs): its own full-width row below `sm`, inline in the masthead from `sm`. */
function Nav({ className }: { readonly className?: string }) {
  return (
    <TabsList aria-label='ワークスペース' className={cn('gap-0.5 sm:gap-1', className)}>
      {NAV.map((item) => (
        <TabsTrigger
          key={item.value}
          value={item.value}
          title={item.title}
          className='px-2 after:inset-x-2 max-sm:flex-1 sm:px-2.5 sm:after:inset-x-2.5'
        >
          {item.label}
        </TabsTrigger>
      ))}
    </TabsList>
  )
}

/** Masthead: two rows below `sm` (wordmark + utilities, then tabs), a single 52px row from `sm`. Must render inside `<Tabs>`. */
export function HeaderBar({ info, onLogout }: HeaderBarProps) {
  const repoName = info.blogRepo.split('/').at(-1)
  const runtime = info.runtime === 'docker' ? 'Docker' : 'Cloudflare Workers'
  return (
    <header className='sticky top-0 z-30 shrink-0 border-b bg-background/92 backdrop-blur-sm sm:h-13'>
      <div className='flex flex-wrap items-stretch sm:h-full sm:flex-nowrap sm:gap-7 sm:px-5'>
        <div className='flex h-12 shrink-0 items-center px-3 max-sm:order-1 max-sm:flex-1 sm:h-auto sm:px-0'>
          <Wordmark className='text-[1.1875rem] font-bold leading-none tracking-[-0.02em]' />
        </div>
        <Nav className='h-10 w-full border-t px-3 max-sm:order-3 sm:h-full sm:w-auto sm:shrink-0 sm:border-t-0 sm:px-0' />
        <div className='flex h-12 shrink-0 items-center gap-0.5 px-3 max-sm:order-2 sm:ml-auto sm:h-auto sm:gap-1 sm:px-0'>
          <a
            href={`https://github.com/${info.blogRepo}`}
            target='_blank'
            rel='noopener noreferrer'
            title={`公開先: ${info.blogRepo} (${info.baseBranch}) / ${runtime}`}
            className='mr-1 hidden items-center gap-1 rounded-md px-2 py-1 font-mono text-xs text-muted-foreground outline-none transition-ink hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45 md:inline-flex'
          >
            <span className='max-w-[14rem] truncate'>{repoName === undefined ? info.blogRepo : repoName}</span>
            <ArrowUpRight aria-hidden='true' className='size-3.5 shrink-0' />
          </a>
          <ThemeToggle />
          <Button
            type='button'
            variant='ghost'
            size='icon-sm'
            aria-label='サインアウト'
            title='サインアウト'
            onClick={onLogout}
          >
            <LogOut />
          </Button>
        </div>
      </div>
    </header>
  )
}

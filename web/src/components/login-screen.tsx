import { ThemeToggle, Wordmark } from '@web/components/header-bar'
import { Button } from '@web/components/ui/button'
import { Input } from '@web/components/ui/input'
import { Label } from '@web/components/ui/label'
import { ApiError, createApiClient, describeApiError } from '@web/lib/api-client'
import type { AuthCheckResponse } from '@web/lib/types'
import { cn } from '@web/lib/utils'
import { LoaderCircle } from 'lucide-react'
import { type FormEvent, useId, useState } from 'react'

interface LoginScreenProps {
  readonly onLogin: (token: string, info: AuthCheckResponse) => void
  /** Shown above the form (e.g. "session expired"). */
  readonly notice?: string | null
}

const loginErrorMessage = (error: unknown): string => {
  if (error instanceof ApiError && error.status === 503) {
    return '管理 API は無効化されています。サーバー側で ADMIN_API_TOKEN を設定してください (503)。'
  }
  if (error instanceof ApiError && error.status === 401) {
    return 'トークンが正しくありません (401)。ADMIN_API_TOKEN の値を確認してください。'
  }
  return describeApiError(error)
}

/** Full-viewport typographic gate: masthead, one sentence of purpose, a token field and a single CTA. */
export function LoginScreen({ onLogin, notice = null }: LoginScreenProps) {
  const inputId = useId()
  const hintId = useId()
  const messageId = useId()
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = token.trim()
    if (trimmed === '' || busy) return
    setBusy(true)
    setError(null)
    try {
      const info = await createApiClient(trimmed).checkAuth()
      onLogin(trimmed, info)
    } catch (caught) {
      setError(loginErrorMessage(caught))
      setBusy(false)
    }
  }

  const message = error === null ? notice : error
  return (
    <div className='flex min-h-dvh flex-col'>
      <div className='flex justify-end px-4 pt-4 sm:px-6'>
        <ThemeToggle />
      </div>
      <main className='flex w-full flex-1 items-center justify-center px-6 pb-[12vh]'>
        <div className='flex w-full max-w-[400px] flex-col gap-9 border-l border-primary/35 pl-6 sm:pl-8'>
          <div className='flex flex-col gap-3'>
            <h1 className='text-[2.5rem] font-bold leading-[1.1] tracking-[-0.03em] sm:text-[2.75rem]'>
              <Wordmark />
            </h1>
            <p className='text-pretty text-prose text-muted-foreground [word-break:auto-phrase]'>
              マージされた PR から記事の下書きを育て、推敲・公開準備を行うための管理ワークベンチです。
            </p>
          </div>
          <form onSubmit={submit} className='flex flex-col gap-5' noValidate>
            {message !== null && (
              <p id={messageId} role='alert' className='flex items-start gap-2 text-sm'>
                <span
                  aria-hidden='true'
                  className={cn(
                    'mt-[0.55rem] size-1.5 shrink-0 rounded-full',
                    error === null ? 'bg-primary' : 'bg-destructive'
                  )}
                />
                <span className={error === null ? 'text-foreground' : 'text-destructive'}>{message}</span>
              </p>
            )}
            <div className='flex flex-col gap-2'>
              <Label htmlFor={inputId} className='text-sm'>
                管理トークン
              </Label>
              <Input
                id={inputId}
                type='password'
                autoComplete='off'
                autoFocus
                spellCheck={false}
                value={token}
                placeholder='ADMIN_API_TOKEN'
                className='h-10 font-mono'
                aria-invalid={error !== null}
                aria-describedby={message === null ? hintId : `${messageId} ${hintId}`}
                onChange={(event) => setToken(event.target.value)}
              />
              <p id={hintId} className='text-xs text-muted-foreground'>
                トークンはこのタブの sessionStorage にだけ保存され、タブを閉じると消えます。
              </p>
            </div>
            <Button type='submit' size='lg' className='w-full' disabled={busy || token.trim() === ''}>
              {busy && <LoaderCircle className='animate-spin' />}
              サインイン
            </Button>
          </form>
        </div>
      </main>
    </div>
  )
}

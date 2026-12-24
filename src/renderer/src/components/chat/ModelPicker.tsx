import React from 'react'
import { CaretDown } from '@phosphor-icons/react/dist/csr/CaretDown'
import type { ChatModelOption, ChatEffort, Session } from '@shared/types'
import { DEFAULT_CHAT_MODEL, EFFORT_LEVELS, modelName, modelOptionLabel } from '@shared/models'
import { useStore } from '../../state/store'
import { Check } from '../Icons'
import { Flyout } from '../Flyout'

export function ModelPicker({
  session,
  model,
  effort,
  live
}: {
  session: Session
  model: string | null
  effort: ChatEffort
  live: boolean
}): React.ReactElement {
  const [anchor, setAnchor] = React.useState<HTMLButtonElement | null>(null)
  const [models, setModels] = React.useState<ChatModelOption[] | null>(null)
  const [failed, setFailed] = React.useState(false)
  const setModel = useStore((s) => s.setChatModel)
  const setEffort = useStore((s) => s.setChatEffort)
  const starting = useStore((s) => s.config?.defaultChatModel ?? DEFAULT_CHAT_MODEL)
  const setStarting = useStore((s) => s.setDefaultChatModel)
  // Refresh on each open. The first request during startup can have only the
  // fallback aliases. Main caches the CLI's actual reply for this project.
  React.useEffect(() => {
    if (!anchor) return
    let current = true
    setFailed(false)
    window.vivarium.chatModels(session.id).then(
      (list) => {
        if (current) setModels(list)
      },
      () => {
        if (current) setFailed(true)
      }
    )
    return () => {
      current = false
    }
  }, [anchor, session.id])
  const picked = models?.find((m) =>
    session.model ? m.value === session.model : model !== null && (m.value === model || m.detail === model)
  )
  const supported = new Set(picked ? picked.effortLevels : models?.flatMap((m) => m.effortLevels ?? []))
  const levels = EFFORT_LEVELS.filter((l) => supported.has(l))
  const name = modelName(model ?? session.model ?? null)
  // The default is shared by every project and each project's CLI has its own
  // list, so this list may spell it as an alias or not have it at all. A missing
  // one keeps an option of its own, or the select would show another model.
  const usable = models?.filter((m) => !m.disabled) ?? []
  const startingOption =
    usable.find((m) => m.value === starting) ?? usable.find((m) => m.detail === starting)
  return (
    <>
      <button
        className="model-picker"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        aria-label={'Model and effort, ' + name + ', ' + effort}
        title={(model ?? name) + ' · ' + effort + ' effort'}
        onClick={(e) => setAnchor(e.currentTarget)}
      >
        <i
          title={live ? 'Claude is running' : 'Chat offline'}
          style={{ background: live ? 'var(--ok)' : 'var(--dim)' }}
        />
        <strong>{name}</strong>
        <span>{effort}</span>
        <CaretDown size={12} />
      </button>
      {anchor && (
        <Flyout anchor={anchor} label="Model and effort" close={() => setAnchor(null)}>
          <h3>Model</h3>
          {failed ? (
            <p>Couldn’t load models. Reopen to retry.</p>
          ) : !models ? (
            <p>Loading models…</p>
          ) : (
            <>
              {models.map((m) => (
                <button
                  key={m.value}
                  className="model-line"
                  disabled={!!m.disabled}
                  aria-pressed={m === picked}
                  title={m.disabled ?? m.detail ?? m.value}
                  onClick={() => {
                    setAnchor(null)
                    void setModel(session.id, m.value)
                  }}
                >
                  <strong>{modelOptionLabel(m.value, m.label, m.detail)}</strong>
                  <small>{m.disabled ?? m.detail}</small>
                  {m === picked && <Check size={15} />}
                </button>
              ))}
              <h3 title="On a running chat, changing effort sends a local /effort command">
                Reasoning effort
              </h3>
              {levels.length ? (
                <div className="efforts">
                  {levels.map((l) => (
                    <button key={l} aria-pressed={effort === l} onClick={() => void setEffort(session.id, l)}>
                      {l}
                    </button>
                  ))}
                </div>
              ) : (
                <p>Unavailable for this model</p>
              )}
              <label className="starting-model">
                New chats start on
                <select
                  value={startingOption?.value ?? starting}
                  onChange={(e) => void setStarting(e.target.value)}
                >
                  {!startingOption && <option value={starting}>{modelName(starting)}</option>}
                  {usable.map((m) => (
                    <option key={m.value} value={m.value}>
                      {modelOptionLabel(m.value, m.label, m.detail)}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
        </Flyout>
      )}
    </>
  )
}

import { useContext, useEffect, useState } from 'react'
import { ArrowUp, Check, Pencil, Trash, Upload, X } from 'lucide-react'
import { api, UI, useTask, type Agent, type Choice } from './api'
import { Button } from './Button'
import { Badge } from './components/ui/badge'
import { Checkbox } from './components/ui/checkbox'
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList
} from './components/ui/command'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from './components/ui/dialog'
import { Input } from './components/ui/input'
import { Select } from './components/ui/select'
import { Textarea } from './components/ui/textarea'
import { nativeChatModelSearchMatcher, nativeChatModelSearchText } from './model-search'

export type Model = Choice & {
  id: string
  label: string
  provider: string
  aliases: string[]
  tier: string
  efforts: string[]
  available: boolean
  legacy?: boolean
  default_effort?: string
  default_backup?: string[] | null
}

type Skill = {
  name: string
  scope: string
  description: string
  source: string
  path: string
  editable: boolean
  content?: string
}

export function backups(
  old: string,
  next: string,
  list: string[],
  models: Model[],
  explicit?: string[]
) {
  const healthy = (id: string) => models.find((m) => m.id === id)?.available !== false
  const remaining = list.filter((id) => id !== old)
  const rotated = healthy(old)
    ? [old, ...remaining]
    : [...remaining.filter(healthy), old, ...remaining.filter((id) => !healthy(id))]
  const configured = models.find((m) => m.id === next)?.default_backup
  const order = explicit ?? (old === next ? list : configured?.length ? configured : rotated)
  return [...new Set(order.filter((id) => id && id !== next))]
}

function resolve(c: Choice | undefined, models: Model[]) {
  return (
    c?.model_id ||
    c?.id ||
    models.find((m) => m.backend === c?.backend && m.model === c?.model)?.id ||
    c?.model ||
    ''
  )
}

export function Models({
  agent,
  local,
  close
}: {
  agent: Agent
  local: boolean
  close(): void
}) {
  const ui = useContext(UI)
  const { busy, run } = useTask()
  const [models, set] = useState<Model[]>([])
  const [skills, library] = useState<Skill[]>([])
  const [preview, previews] = useState<Record<string, string[]>>({})
  const [search, filter] = useState('')
  const [picked, pick] = useState('')
  const [effort, level] = useState(agent.choice?.effort ?? '')
  const [explicit, order] = useState<string[]>()
  const [active, toggle] = useState(agent.skills ?? [])
  const [editing, edit] = useState<Partial<Skill>>()
  const [error, warn] = useState('')
  const [legacy, include] = useState(false)

  const load = () => api<{ skills: Skill[] }>('skills').then((r) => library(r.skills))

  useEffect(() => {
    api<{ models: Model[]; backup_preview?: Record<string, string[]> }>('models')
      .then((r) => {
        set(r.models)
        previews(r.backup_preview ?? {})
      })
      .catch((e) => warn(e.message))
    if (!local) load().catch((e) => warn(e.message))
  }, [local])

  const current = resolve(agent.choice, models)
  const primary = picked || current
  const selected = models.find((m) => m.id === primary)
  const list = backups(
    current,
    primary,
    (agent.choices ?? []).slice(1).map((c) => resolve(c, models)),
    models,
    explicit ?? preview[primary]
  )
  const match = nativeChatModelSearchMatcher(search)
  const rows = models.filter(
    (m) =>
      (!local || m.backend === agent.choice?.backend) &&
      (!m.legacy || legacy || search) &&
      (!match ||
        match(
          nativeChatModelSearchText([
            m.id,
            m.label,
            m.model,
            m.backend,
            m.provider,
            m.tier,
            ...(m.aliases ?? [])
          ])
        ))
  )

  const perform = (work: () => Promise<unknown>) =>
    run(async () => {
      warn('')
      try {
        await work()
      } catch (e) {
        warn((e as Error).message)
      }
    })

  return (
    <Dialog open onOpenChange={(v) => !v && close()}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <div className="flex min-w-0 items-center gap-2">
            <i data-role={agent.role} />
            <DialogTitle className="truncate">Model configuration · {agent.id}</DialogTitle>
            {local && <Badge variant="compactMuted">Current harness</Badge>}
          </div>
          <Button icon={X} label="Close configuration" variant="ghost-muted" onClick={close} />
        </DialogHeader>

        {error && (
          <div className="border-b border-destructive/25 bg-destructive/10 px-5 py-2">
            <p role="alert" className="text-xs font-medium text-destructive">
              {error}
            </p>
          </div>
        )}

        <div className="scrollbar-sleek flex-1 space-y-5 overflow-y-auto px-5 py-4">
          <section className="space-y-2.5">
            <Command shouldFilter={false} label="Models">
              <CommandInput
                placeholder={local ? 'Search current harness' : 'Search all harnesses'}
                value={search}
                onValueChange={filter}
              />
              <CommandList>
                <CommandEmpty>No matching models</CommandEmpty>
                {rows.map((m) => {
                  const isPrimary = primary === m.id
                  return (
                    <CommandItem
                      key={m.id}
                      value={m.id}
                      disabled={m.available === false}
                      onSelect={() => {
                        pick(m.id)
                        level(m.effort || m.default_effort || '')
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="flex size-4 shrink-0 items-center justify-center text-orch-brand">
                          {isPrimary ? <Check className="size-3.5 stroke-[2.5]" /> : null}
                        </span>
                        <strong className="truncate font-medium text-foreground">
                          {m.label || m.model}
                        </strong>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {m.backend && <Badge variant="compactMuted">{m.backend}</Badge>}
                        {m.tier && <Badge variant="compactOutline">{m.tier}</Badge>}
                        {m.available === false && (
                          <Badge variant="destructive">unavailable</Badge>
                        )}
                      </div>
                    </CommandItem>
                  )
                })}
              </CommandList>
            </Command>

            <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
                <Checkbox checked={legacy} onChange={(e) => include(e.target.checked)} />
                <span>Include legacy models</span>
              </label>
              <div className="flex items-center gap-2">
                <Badge variant="brand" className="font-mono">
                  {primary || 'None'}
                </Badge>
                <label className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  <span>Effort</span>
                  <Select size="xs" value={effort} onChange={(e) => level(e.target.value)}>
                    {[...new Set([effort, ...(selected?.efforts ?? [])])].map((v) => (
                      <option key={v} value={v}>
                        {v || 'Default'}
                      </option>
                    ))}
                  </Select>
                </label>
              </div>
            </div>
          </section>

          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                Backup order
              </h2>
              {!local && (
                <Select
                  size="xs"
                  aria-label="Add backup"
                  value=""
                  onChange={(e) => order([...list, e.target.value])}
                >
                  <option value="" disabled>
                    Add backup
                  </option>
                  {models
                    .filter((m) => m.id !== primary && !list.includes(m.id))
                    .map((m) => (
                      <option value={m.id} key={m.id}>
                        {m.id}
                      </option>
                    ))}
                </Select>
              )}
            </div>
            {list.length > 0 ? (
              <ol className="divide-y divide-border rounded-lg border border-border bg-card">
                {list.map((id, i) => (
                  <li
                    key={id}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs"
                  >
                    <span className="min-w-0 truncate font-mono text-foreground">
                      {i + 1}. {id}
                    </span>
                    {!local && (
                      <div className="flex shrink-0 items-center gap-1">
                        <Button
                          icon={ArrowUp}
                          label={'Promote ' + id}
                          variant="ghost-muted"
                          size="icon-xs"
                          disabled={!i}
                          onClick={() => {
                            const next = [...list]
                            next.splice(i, 1)
                            next.splice(i - 1, 0, id)
                            order(next)
                          }}
                        />
                        <Button
                          icon={X}
                          label={'Remove ' + id}
                          variant="ghost-muted"
                          size="icon-xs"
                          onClick={() => order(list.filter((v) => v !== id))}
                        />
                      </div>
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="rounded-lg border border-dashed border-border px-3 py-2 text-xs text-muted-foreground">
                No backup models configured.
              </p>
            )}
          </section>

          {!local && (
            <section className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h2 className="text-2xs font-semibold uppercase tracking-wider text-muted-foreground">
                    Skill library
                  </h2>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Active · {active.join(', ') || 'None'}
                  </p>
                </div>
                <Button
                  word="New"
                  label="New skill"
                  variant="outline"
                  size="toolbar"
                  onClick={() => edit({ scope: 'project', content: '' })}
                />
              </div>

              {agent.unresolved_skills?.length ? (
                <p
                  role="alert"
                  className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
                >
                  Unresolved · {agent.unresolved_skills.join(', ')}
                </p>
              ) : null}

              {editing && (
                <fieldset className="space-y-2.5 rounded-xl border border-border bg-muted/35 p-3.5">
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-[120px_minmax(0,1fr)]">
                    <Select
                      aria-label="Skill scope"
                      disabled={!!editing.path}
                      value={editing.scope}
                      onChange={(e) => edit({ ...editing, scope: e.target.value })}
                    >
                      <option value="project">Project</option>
                      <option value="global">Global</option>
                    </Select>
                    <Input
                      aria-label="Skill name"
                      placeholder="Skill name"
                      disabled={!!editing.path}
                      value={editing.name ?? ''}
                      onChange={(e) => edit({ ...editing, name: e.target.value })}
                    />
                  </div>
                  <Input
                    aria-label="Skill description"
                    placeholder="Short description"
                    value={editing.description ?? ''}
                    onChange={(e) => edit({ ...editing, description: e.target.value })}
                  />
                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs hover:bg-accent">
                      <Upload className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span>Import SKILL.md</span>
                      <input
                        type="file"
                        accept=".md,text/markdown"
                        className="sr-only"
                        onChange={(e) => {
                          const file = e.target.files?.[0]
                          if (file)
                            void perform(async () =>
                              edit({ ...editing, content: await file.text() })
                            )
                        }}
                      />
                    </label>
                    <div className="flex items-center gap-1.5">
                      <Button
                        word="Cancel"
                        label="Cancel skill edit"
                        variant="ghost"
                        size="toolbar"
                        onClick={() => edit(undefined)}
                      />
                      <Button
                        word="Save"
                        label="Save skill"
                        variant="default"
                        size="toolbar"
                        disabled={busy || !editing.name || !editing.content}
                        onClick={() =>
                          perform(async () => {
                            const { scope, name, description = '', content } = editing
                            await api('skills', { scope, name, description, content })
                            await load()
                            edit(undefined)
                            ui.refresh()
                          })
                        }
                      />
                    </div>
                  </div>
                  <Textarea
                    mono
                    rows={6}
                    aria-label="Skill content"
                    placeholder="# Skill instructions…"
                    value={editing.content}
                    onChange={(e) => edit({ ...editing, content: e.target.value })}
                  />
                </fieldset>
              )}

              <div className="divide-y divide-border rounded-lg border border-border bg-card">
                {skills.length === 0 && (
                  <p className="px-3 py-3 text-xs text-muted-foreground">
                    No skills discovered in project, global, or harness libraries.
                  </p>
                )}
                {skills.map((skill) => {
                  const { name, scope, editable } = skill
                  const shadowed =
                    scope === 'global' &&
                    skills.some((s) => s.scope === 'project' && s.name === name)
                  return (
                    <div key={scope + skill.path + name} className="space-y-1 px-3 py-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-[13px] font-medium text-foreground">
                          <Checkbox
                            disabled={shadowed}
                            checked={!shadowed && active.includes(name)}
                            onChange={(e) =>
                              toggle(
                                e.target.checked
                                  ? [...active, name]
                                  : active.filter((n) => n !== name)
                              )
                            }
                          />
                          <span className="truncate">{name}</span>
                          <Badge variant="compactMuted">
                            {scope} · {skill.source}
                          </Badge>
                          {shadowed && (
                            <Badge variant="warning">overridden by project</Badge>
                          )}
                        </label>
                        {editable && ['project', 'global'].includes(scope) && (
                          <div className="flex shrink-0 items-center gap-0.5">
                            <Button
                              icon={Pencil}
                              label={'Edit ' + scope + ' ' + name}
                              variant="ghost-muted"
                              size="icon-xs"
                              onClick={() =>
                                perform(async () => {
                                  const content =
                                    skill.content ??
                                    (
                                      await api<{ content: string }>(
                                        'file?path=' + encodeURIComponent(skill.path)
                                      )
                                    ).content
                                  if (content == null) throw Error('Skill content unavailable')
                                  edit({ ...skill, content })
                                })
                              }
                            />
                            <Button
                              icon={Trash}
                              label={'Delete ' + scope + ' ' + name}
                              variant="ghost-destructive"
                              size="icon-xs"
                              onClick={() =>
                                perform(async () => {
                                  if (
                                    !window.confirm('Delete ' + scope + ' skill ' + name + '?')
                                  )
                                    return
                                  await api(
                                    'skills?' + new URLSearchParams({ scope, name }),
                                    undefined,
                                    'DELETE'
                                  )
                                  await load()
                                  edit(undefined)
                                  ui.refresh()
                                })
                              }
                            />
                          </div>
                        )}
                      </div>
                      {skill.description && (
                        <p className="pl-6 text-xs text-muted-foreground">{skill.description}</p>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}
        </div>

        <DialogFooter>
          <Button
            word="Cancel"
            label="Close without applying"
            variant="ghost"
            size="sm"
            onClick={close}
          />
          <Button
            word="Apply"
            label="Apply model configuration"
            variant="default"
            size="sm"
            disabled={busy || !selected || selected.available === false}
            onClick={() =>
              perform(async () => {
                await ui.command('SwitchModel', {
                  agent: agent.id,
                  model: primary,
                  effort,
                  ...(!local && { backups: list, skills: active })
                })
                close()
              })
            }
          />
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

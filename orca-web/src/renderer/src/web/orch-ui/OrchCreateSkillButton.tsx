import React, { useState } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { INSTALLED_AGENT_SKILLS_CHANGED_EVENT } from '@/hooks/skills/discovery/installed-agent-skills-change-event'
import { saveOrchManagedSkill } from '../orch-bridge/orch-skills-accounts-api'

export function OrchCreateSkillButton(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'project' | 'global'>('project')
  const [description, setDescription] = useState('')
  const [content, setContent] = useState('# Skill Instructions\n\nDescribe when and how to apply this skill.\n')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) return
    setSaving(true)
    setError(null)
    try {
      await saveOrchManagedSkill({
        name: name.trim(),
        scope,
        description: description.trim() || undefined,
        content
      })
      window.dispatchEvent(new Event(INSTALLED_AGENT_SKILLS_CHANGED_EVENT))
      setOpen(false)
      setName('')
      setDescription('')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="orch-new-skill-button"
        onClick={() => setOpen(true)}
      >
        <Plus className="size-3.5" />
        New Skill
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>Create / Update Orch Skill</DialogTitle>
            <DialogDescription>
              Project skills (<code className="font-mono">.orch/skills/</code>) override Global skills (<code className="font-mono">~/.orch/skills/</code>).
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="skill-name"
                className="sm:col-span-2 font-mono text-xs"
                required
              />
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as 'project' | 'global')}
                aria-label="Skill scope"
                className="h-9 rounded-md border border-input bg-background px-2.5 text-xs"
              >
                <option value="project">Project (.orch/skills)</option>
                <option value="global">Global (~/.orch/skills)</option>
              </select>
            </div>

            <Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Short description shown in $ skill picker"
              className="text-xs"
            />

            <Textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={8}
              className="font-mono text-xs"
              placeholder="SKILL.md markdown content"
              required
            />

            {error ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {error}
              </div>
            ) : null}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving || !name.trim()}>
                {saving ? 'Saving…' : 'Save Skill'}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

import { OrchRequestFeedback } from '@/components/settings/orch/OrchRequestFeedback'
import { useTranslate } from '@/i18n/use-translate'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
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
  const tr = useTranslate()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'project' | 'global'>('project')
  const [description, setDescription] = useState('')
  const [draft, setContent] = useState<string>()
  const content = draft ?? tr('orch.skill.skillInstructionsDescribeWhenAndHow', "# Skill Instructions\n\nDescribe when and how to apply this skill.\n")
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
      setContent(undefined)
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
        {tr('orch.skill.newSkill', "New Skill")}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent phoneSheet size="form" scrollable busy={saving} className="sm:max-w-[520px]">
          <DialogHeader>
            <DialogTitle>{tr('orch.skill.createUpdateOrchSkill', "Create / Update Orch Skill")}</DialogTitle>
            <DialogDescription>
              {tr('orch.skill.projectSkills', "Project skills (")}<code className="font-mono">.orch/skills/</code>{tr('orch.skill.overrideGlobalSkills', ") override Global skills (")}<code className="font-mono">~/.orch/skills/</code>).
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleSave} className="space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <label className="sm:col-span-2">{tr('orch.skill.skillName', "Skill name")}<Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={tr('orch.skill.skillNameLabel', "skill-name")}
                className="sm:col-span-2 font-mono text-xs"
                required
              />
              </label>
              <div>{tr('orch.skill.skillScope', "Skill scope")}<ToggleGroup type="single" variant="outline" value={scope}
                onValueChange={value => { if (value === 'project' || value === 'global') setScope(value) }}>
                <ToggleGroupItem value="project">{tr('orch.skill.project', "Project")}</ToggleGroupItem>
                <ToggleGroupItem value="global">{tr('orch.skill.global', "Global")}</ToggleGroupItem>
              </ToggleGroup></div>
            </div>

            <label>{tr('orch.skill.description', "Description")}<Input
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={tr('orch.skill.shortDescriptionShownInSkillPicker', "Short description shown in $ skill picker")}
              className="text-xs"
            />

            </label>
            <label>{tr('orch.skill.instructions', "Instructions")}<Textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={8}
              className="font-mono text-xs"
              placeholder={tr('orch.skill.skillMdMarkdownContent', "SKILL.md markdown content")}
              required
            />

            </label>
            {error ? (
              <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <OrchRequestFeedback detail={error} />
              </div>
            ) : null}

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                {tr('orch.skill.cancel', "Cancel")}
              </Button>
              <Button type="submit" disabled={saving || !name.trim()}>
                {saving ? tr('orch.skill.saving', "Saving…") : tr('orch.skill.saveSkill', "Save Skill")}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}

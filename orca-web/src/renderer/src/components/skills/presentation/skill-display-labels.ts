import type { SkillSourceKind } from '../../../../../shared/skills/discovery/skills'
import { getUiLanguageTag, translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

// Simplified Orch skill scopes: Global (home), Project (repo), Built-in (bundled).
export function sourceKindLabel(kind: SkillSourceKind, t: Translate = translate): string {
  const isZh = getUiLanguageTag().toLowerCase().startsWith('zh')
  switch (kind) {
    case 'home':
      return t('orch.skills.scope.global', isZh ? '全局' : 'Global')
    case 'repo':
      return t('orch.skills.scope.project', isZh ? '项目' : 'Project')
    case 'bundled':
      return t('orch.skills.scope.builtin', isZh ? '内置' : 'Built-in')
    case 'plugin':
      return t('auto.components.skills.sourceKind.plugin', 'Plugin')
  }
}

export function skillCountLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.skill', '{{count}} skills', {
    count,
    defaultValue_one: '{{count}} skill'
  })
}

export function sourceCountLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.source', '{{count}} sources', {
    count,
    defaultValue_one: '{{count}} source'
  })
}

export function fileCountLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.file', '{{count}} files', {
    count,
    defaultValue_one: '{{count}} file'
  })
}

export function shareLinkCountLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.link', '{{count}} links', {
    count,
    defaultValue_one: '{{count}} link'
  })
}

export function resultCountLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.result', '{{count}} results', {
    count,
    defaultValue_one: '{{count}} result'
  })
}

export function selectedCountLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.selected', '{{count}} selected', { count })
}

export function shareSelectionActionLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.share', 'Share {{count}} skills', {
    count,
    defaultValue_one: 'Share {{count}} skill'
  })
}

export function installSkillsActionLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.install', 'Install {{count}} skills', {
    count,
    defaultValue_one: 'Install {{count}} skill'
  })
}

export function retrySkillsActionLabel(count: number, t: Translate = translate): string {
  return t('auto.components.skills.count.retry', 'Retry {{count}} skills', {
    count,
    defaultValue_one: 'Retry {{count}} skill'
  })
}

import { useRef } from 'react'
import { Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { RailPageSearch } from '@/components/rail-page/RailPageSearch'
import {
  RailPageFilterButton,
  RailPageToolbar,
  RailPageViews
} from '@/components/rail-page/RailPageToolbar'
import { useTranslate } from '@/i18n/use-translate'
import type { SkillSourceKind } from '../../../../../shared/skills/discovery/skills'
import {
  resultCountLabel,
  sourceKindLabel
} from '../presentation/skill-display-labels'
import type { SkillsFilterState } from './skills-filter'
import type { SkillsPageView } from './skills-page-view'
import type { SkillAgentOption } from './skill-agent-filter'

const SOURCE_KINDS: SkillSourceKind[] = ['home', 'repo', 'bundled']
type SkillView = SkillsFilterState['sourceKind']

export function SkillsFilterToolbar({
  view,
  filters,
  agentOptions,
  sourceCounts,
  totalCount,
  resultCount,
  harnessBuiltinCount = 0,
  linkCount: _linkCount = 0,
  linkCountKnown: _linkCountKnown = true,
  onOpenSharedLinks: _onOpenSharedLinks,
  onSelectSource,
  onFiltersChange
}: {
  view: SkillsPageView
  filters: SkillsFilterState
  agentOptions: readonly SkillAgentOption[]
  sourceCounts: Record<SkillSourceKind, number>
  totalCount: number | null
  resultCount: number
  harnessBuiltinCount?: number
  linkCount?: number
  linkCountKnown?: boolean
  onOpenSharedLinks?: () => void
  onSelectSource: (next: SkillsFilterState['sourceKind']) => void
  onFiltersChange: (next: SkillsFilterState) => void
}): React.JSX.Element {
  const t = useTranslate()
  const inputRef = useRef<HTMLInputElement>(null)
  const agentFiltered = filters.agent !== 'all'
  const showResultCount = filters.query.trim() !== '' || agentFiltered
  const filtered = showResultCount || filters.sourceKind !== 'all'
  const searchLabel = t('auto.components.skills.SkillsPage.a68dee6a32', 'Search skills')
  return (
    <>
      <RailPageToolbar
        fadeOverflow
        start={
          <RailPageViews<SkillView>
            label={t('auto.components.skills.SkillsPage.viewSwitch', 'Show')}
            hideCountsWhenNarrow
            value={filters.sourceKind}
            onValueChange={(next) => onSelectSource(next)}
            items={[
              {
                value: 'all',
                label: t('auto.components.skills.SkillsPage.allSources', 'All'),
                count: totalCount
              },
              ...SOURCE_KINDS.map((kind) => ({
                value: kind,
                label: sourceKindLabel(kind, t),
                count: totalCount === null ? null : sourceCounts[kind]
              }))
            ]}
          />
        }
        end={
          <>
            <label className="inline-flex h-7 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md border border-border/60 bg-background px-2 text-xs text-muted-foreground hover:text-foreground">
              <Switch
                checked={filters.showHarnessBuiltins === true}
                aria-label={t(
                  'orch.skills.showHarnessBuiltins',
                  'Show harness built-in skills'
                )}
                onCheckedChange={(checked) =>
                  onFiltersChange({ ...filters, showHarnessBuiltins: checked })
                }
              />
              <span>
                {t('orch.skills.showHarnessBuiltins', 'Show harness built-in skills')}
              </span>
              {harnessBuiltinCount > 0 ? (
                <span className="tabular-nums text-[11px] text-muted-foreground">
                  ({harnessBuiltinCount})
                </span>
              ) : null}
            </label>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <RailPageFilterButton
                  activeCount={Number(agentFiltered)}
                  className="h-7 px-2 text-xs"
                />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>
                  {t('auto.components.skills.SkillsPage.filterProvider', 'Filter by agent')}
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={filters.agent}
                  onValueChange={(agent) => onFiltersChange({ ...filters, agent })}
                >
                  <DropdownMenuRadioItem value="all">
                    {t('auto.components.skills.filter.allAgents', 'All agents')}
                  </DropdownMenuRadioItem>
                  {agentOptions.map((option) => (
                    <DropdownMenuRadioItem key={option.id} value={option.id}>
                      {option.label} <span className="text-muted-foreground">{option.count}</span>
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
                {filtered ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      onSelect={() =>
                        onFiltersChange({
                          query: '',
                          sourceKind: 'all',
                          agent: 'all',
                          showHarnessBuiltins: filters.showHarnessBuiltins
                        })
                      }
                    >
                      {t('auto.components.skills.SkillsPage.clearFilters', 'Clear filters')}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
            <RailPageSearch inputRef={inputRef} hasValue={filters.query !== ''}>
              <div className="relative w-full">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  ref={inputRef}
                  value={filters.query}
                  onChange={(event) => onFiltersChange({ ...filters, query: event.target.value })}
                  placeholder={searchLabel}
                  aria-label={searchLabel}
                  density="compact"
                  surface="background"
                  inset="leadingIcon"
                  className="h-7 text-xs"
                  adornment={filters.query === '' ? 'shortcut' : 'none'}
                />
              </div>
            </RailPageSearch>
          </>
        }
      />
      <div
        className={
          showResultCount
            ? 'px-(--rail-page-gutter) py-1 text-right text-xs text-muted-foreground'
            : 'sr-only'
        }
        role="status"
        aria-live="polite"
      >
        {resultCountLabel(resultCount, t)}
      </div>
    </>
  )
}

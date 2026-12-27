import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { discoverSkillsForRuntimeTarget } from '@/runtime/skills/configuration/runtime-skills-client'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { useActiveSkillDiscoveryRuntimeTarget } from '@/hooks/skills/discovery/use-active-skill-discovery-runtime-target'
import { useMountedRef } from '@/hooks/useMountedRef'
import { getRuntimeTargetHostId } from '@/runtime/rpc/targets/runtime-client-target'
import { UNRESOLVED_OWNER_HOST_ID } from '../../../../shared/execution-host/execution-host'
import type {
  DiscoveredSkill,
  SkillDiscoveryResult
} from '../../../../shared/skills/discovery/skills'
import { MAX_SKILL_DELETE_BATCH } from '../../../../shared/skills/deletion/skill-delete-contract'
import { SkillsList } from './catalog/SkillsList'
import { SkillsPageHeader } from './catalog/SkillsPageHeader'
import { SkillsFilterToolbar } from './catalog/SkillsFilterToolbar'
import { SkillsSelectionHeader } from './catalog/SkillsSelectionHeader'
import {
  SkillsEmptyState,
  SkillsListSkeleton,
  SkillsScanErrorBand
} from './catalog/skills-page-states'
import { SkillsPageDialogs } from './SkillsPageDialogs'
import { RailPage, RailPageScroll } from '@/components/rail-page/RailPage'
import { RailPageRefreshButton } from '@/components/rail-page/RailPageHeader'
import { scannedSkillSourceCount, summarizeSkillSources } from './catalog/skill-source-inventory'
import { useSkillDiscoveryHostLabel } from './catalog/use-skill-discovery-host-label'
import {
  countSkillsBySource,
  filterSkills,
  isHarnessBuiltinDiscoveredSkill,
  type SkillsFilterState
} from './catalog/skills-filter'
import { skillAgentByRootPath, skillAgentOptions } from './catalog/skill-agent-filter'
import { useSkillsPageKeyboardNavigation } from './catalog/use-skills-page-keyboard-navigation'
import { useTranslate } from '@/i18n/use-translate'
import { skillSourceLabelsByEnglish } from '@/lib/host-copy/host-copy-text'
import {
  INSTALLED_AGENT_SKILLS_CHANGED_EVENT,
  INSTALLED_AGENT_SKILLS_REFRESHED_EVENT
} from '@/hooks/skills/discovery/installed-agent-skills-change-event'
import { updatedSkillSelection } from './sharing/skill-share-selection'
import {
  addDeletableSkillResults,
  eligibleDeleteSkillCount,
  retainedDeletableSkillSelection
} from './deletion/skill-delete-selection'
import { skillDeleteActionLabel } from './deletion/skill-delete-copy'
import { SkillDeleteResultBand } from './deletion/SkillDeleteResultBand'
import { useSkillDeleteFlow } from './deletion/use-skill-delete-flow'
import { appStoreActions } from '@/store/actions'

const EMPTY_SKILLS: DiscoveredSkill[] = []
const NO_FILTERS: SkillsFilterState = {
  query: '',
  sourceKind: 'all',
  agent: 'all',
  showHarnessBuiltins: false
}

type SkillScanState = {
  runtimeTarget: RuntimeClientTarget
  result: SkillDiscoveryResult | null
  error: { detail?: string } | null
}

export default function SkillsPage(): React.JSX.Element {
  const t = useTranslate()
  const closeSkillsPage = appStoreActions.closeSkillsPage
  const pendingSkillShareId = useAppStoreKey('pendingSkillShareId')
  const clearPendingSkillShare = appStoreActions.clearPendingSkillShare
  const pendingSkillsSharedView = useAppStoreKey('pendingSkillsSharedView')
  const clearPendingSkillsSharedView = appStoreActions.clearPendingSkillsSharedView
  const runtimeTarget = useActiveSkillDiscoveryRuntimeTarget()
  const hostLabel = useSkillDiscoveryHostLabel(runtimeTarget)
  const [scanState, setScanState] = useState<SkillScanState | null>(null)
  // Target identity changes on host switches and same-ID re-pairs.
  const currentScan = scanState?.runtimeTarget === runtimeTarget ? scanState : null
  const result = currentScan?.result ?? null
  const [loading, setLoading] = useState(true)
  const scanError = currentScan?.error ?? null
  const [selectionMode, setSelectionMode] = useState<'delete' | null>(null)
  const [selectedSkillIds, setSelectedSkillIds] = useState<Set<string>>(() => new Set())
  const [filters, setFilters] = useState<SkillsFilterState>(NO_FILTERS)
  const mountedRef = useMountedRef()
  const scanGenerationRef = useRef(0)

  const loadSkills = useCallback(
    async (refresh = false): Promise<void> => {
      setLoading(true)
      // Guard generations because a cold local scan can resolve after a newer remote scan.
      const scanGeneration = ++scanGenerationRef.current
      const isCurrentScan = (): boolean =>
        mountedRef.current && scanGeneration === scanGenerationRef.current
      if (!runtimeTarget) {
        // Wait for the owner instead of substituting client-local skills for an unresolved remote target.
        return
      }
      try {
        const nextResult = await discoverSkillsForRuntimeTarget(
          runtimeTarget,
          refresh ? { refresh: true } : undefined
        )
        if (isCurrentScan()) {
          setScanState({ runtimeTarget, result: nextResult, error: null })
          setSelectedSkillIds((current) =>
            retainedDeletableSkillSelection(current, nextResult.skills)
          )
        }
      } catch (error) {
        console.error('Failed to discover skills:', error)
        if (isCurrentScan()) {
          // Persist scan errors with retry because toasts disappear before the user can act.
          setScanState((current) => ({
            runtimeTarget,
            result: current?.runtimeTarget === runtimeTarget ? current.result : null,
            error: { detail: readIpcErrorDetail(error) }
          }))
        }
      } finally {
        if (isCurrentScan()) {
          setLoading(false)
        }
      }
    },
    [mountedRef, runtimeTarget]
  )

  useEffect(() => {
    void loadSkills()
  }, [loadSkills])

  useEffect(() => {
    const refresh = (): void => void loadSkills()
    window.addEventListener(INSTALLED_AGENT_SKILLS_CHANGED_EVENT, refresh)
    return () => window.removeEventListener(INSTALLED_AGENT_SKILLS_CHANGED_EVENT, refresh)
  }, [loadSkills])

  useEffect(() => {
    if (pendingSkillsSharedView) {
      clearPendingSkillsSharedView()
    }
  }, [clearPendingSkillsSharedView, pendingSkillsSharedView])

  useEffect(() => {
    if (pendingSkillShareId) {
      clearPendingSkillShare()
    }
  }, [clearPendingSkillShare, pendingSkillShareId])

  const exitSelection = useCallback((): void => {
    setSelectionMode(null)
    setSelectedSkillIds(new Set())
  }, [])

  const deleteFlow = useSkillDeleteFlow(runtimeTarget, hostLabel, () => {
    exitSelection()
    // Refresh this page explicitly and notify other consumers separately to avoid a duplicate host scan.
    void loadSkills(true)
    window.dispatchEvent(new Event(INSTALLED_AGENT_SKILLS_REFRESHED_EVENT))
  })

  useSkillsPageKeyboardNavigation({
    closeSkillsPage,
    exitSelection,
    exitSharedLinks: () => undefined,
    selectionMode,
    view: 'skills'
  })

  const skills = result?.skills ?? EMPTY_SKILLS
  const harnessBuiltinCount = useMemo(
    () => skills.filter(isHarnessBuiltinDiscoveredSkill).length,
    [skills]
  )
  const scopedSkills = useMemo(
    () =>
      filters.showHarnessBuiltins === true
        ? skills
        : skills.filter((skill) => !isHarnessBuiltinDiscoveredSkill(skill)),
    [filters.showHarnessBuiltins, skills]
  )
  const local = runtimeTarget?.kind === 'local'
  const agentByRootPath = useMemo(() => skillAgentByRootPath(result), [result])
  const agentOptions = useMemo(() => skillAgentOptions(result), [result])
  const sourceLabels = useMemo(() => skillSourceLabelsByEnglish(result?.sources, t), [result, t])
  const visibleSkills = useMemo(
    () => filterSkills(skills, filters, agentByRootPath, sourceLabels),
    [agentByRootPath, filters, skills, sourceLabels]
  )
  const sourceCounts = useMemo(() => countSkillsBySource(scopedSkills), [scopedSkills])
  const sourceEntries = useMemo(() => summarizeSkillSources(result), [result])
  const eligibleCount = eligibleDeleteSkillCount(visibleSkills)
  const addSelected = (
    current: ReadonlySet<string>,
    results: readonly DiscoveredSkill[]
  ): Set<string> => addDeletableSkillResults(current, skills, results)

  const totalCount =
    result &&
    !loading &&
    !scanError &&
    sourceEntries.every(({ status }) => status !== 'unavailable')
      ? scopedSkills.length
      : null
  const refreshSkills = (): void => {
    deleteFlow.reprobe()
    void loadSkills()
  }
  const startDeleteSelection = (): void => {
    setSelectionMode('delete')
    setSelectedSkillIds(new Set())
  }

  return (
    <RailPage as="main">
      {selectionMode === 'delete' ? (
        <SkillsSelectionHeader
          refresh={
            <RailPageRefreshButton
              label={t('auto.components.skills.SkillsPage.cb142070b4', 'Refresh')}
              busy={loading}
              onRefresh={refreshSkills}
            />
          }
          title={t(
            'auto.components.skills.SkillsSelectionHeader.deleteTitle',
            'Select skills to delete'
          )}
          icon={<Trash2 className="size-4 shrink-0 text-muted-foreground" />}
          actionIcon={<Trash2 className="size-3.5" />}
          actionLabel={skillDeleteActionLabel(selectedSkillIds.size, t)}
          destructive
          busy={deleteFlow.running}
          selectedCount={selectedSkillIds.size}
          eligibleCount={eligibleCount}
          onSelectAll={() => setSelectedSkillIds((current) => addSelected(current, visibleSkills))}
          onClear={() => setSelectedSkillIds(new Set())}
          onCancel={exitSelection}
          onSubmit={() => {
            const selected = skills.filter((skill) => selectedSkillIds.has(skill.id))
            void deleteFlow.requestDelete(selected)
          }}
        />
      ) : (
        <SkillsPageHeader
          skillCount={totalCount}
          refreshing={loading}
          onRefresh={refreshSkills}
          sourceEntries={sourceEntries}
          scannedSourceCount={scannedSkillSourceCount(sourceEntries)}
          hostLabel={local ? null : hostLabel}
          onClose={closeSkillsPage}
          deleteSupported={deleteFlow.supported}
          deleteUnsupportedReason={deleteFlow.unsupportedReason}
          onStartDelete={startDeleteSelection}
        />
      )}
      <SkillsFilterToolbar
        view="skills"
        filters={filters}
        agentOptions={agentOptions}
        sourceCounts={sourceCounts}
        totalCount={totalCount}
        resultCount={visibleSkills.length}
        harnessBuiltinCount={harnessBuiltinCount}
        onSelectSource={(sourceKind) => {
          setFilters((current) => ({ ...current, sourceKind }))
        }}
        onFiltersChange={setFilters}
      />
      {scanError ? (
        <SkillsScanErrorBand detail={scanError.detail} disabled={loading} onRetry={refreshSkills} />
      ) : null}
      {deleteFlow.result ? (
        <SkillDeleteResultBand result={deleteFlow.result} onDismiss={deleteFlow.dismissResult} />
      ) : null}

      <RailPageScroll as="section" className="scrollbar-sleek min-h-0 flex-1 overflow-y-auto">
        <div className="py-2" data-skills-page-list="true">
          {loading && skills.length === 0 ? (
            <SkillsListSkeleton />
          ) : skills.length > 0 ? (
            <SkillsList
              skills={visibleSkills}
              allSkills={skills}
              local={local}
              ownerHostId={
                runtimeTarget ? getRuntimeTargetHostId(runtimeTarget) : UNRESOLVED_OWNER_HOST_ID
              }
              agentByRootPath={agentByRootPath}
              sourceLabels={sourceLabels}
              selectedIds={selectedSkillIds}
              selectionMode={selectionMode}
              deleteSupported={deleteFlow.supported}
              deleteUnsupportedReason={deleteFlow.unsupportedReason}
              showBuiltIn={filters.showHarnessBuiltins === true}
              builtInCount={harnessBuiltinCount}
              onShowBuiltIn={() =>
                setFilters((current) => ({ ...current, showHarnessBuiltins: true }))
              }
              onClearFilters={() =>
                setFilters((current) => ({
                  ...NO_FILTERS,
                  showHarnessBuiltins:
                    skills.length - harnessBuiltinCount === 0 && harnessBuiltinCount > 0
                      ? true
                      : current.showHarnessBuiltins === true
                }))
              }
              onSelectedChange={(skillId, selected) =>
                setSelectedSkillIds((current) =>
                  updatedSkillSelection(current, skillId, selected, MAX_SKILL_DELETE_BATCH)
                )
              }
              onSelectResults={(results) =>
                setSelectedSkillIds((current) => addSelected(current, results))
              }
              onDelete={(skill) => void deleteFlow.requestDelete([skill])}
            />
          ) : result ? (
            <SkillsEmptyState onRefresh={refreshSkills} />
          ) : null}
        </div>
      </RailPageScroll>

      <SkillsPageDialogs />
    </RailPage>
  )
}

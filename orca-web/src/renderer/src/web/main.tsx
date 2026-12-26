import '../assets/renderer.css'

import React, { Suspense } from 'react'
import ReactDOM from 'react-dom/client'
import { lazyWithRetry as lazy } from '@/app-shell/startup/lazy-with-retry'
import { RecoverableRenderErrorBoundary } from '../components/error-boundaries/RecoverableRenderErrorBoundary'
import { I18nProvider } from '../i18n/I18nProvider'
import { useTranslate } from '@/i18n/use-translate'
import { installOsFileDropCancellationGuard } from '../lib/files/drop/os-file-drop-cancellation-guard'
import { installBodyOverlayAttributes } from '../lib/overlay-interaction/body-overlay-attributes'
import { installAppKeyboardRouter } from '../lib/keyboard/app-keyboard-router'
import { installOrchPreloadApi } from './orch-preload-api'
import { OrchWorkspaceCoordinator } from './orch-ui/OrchWorkspaceCoordinator'

// Install Orch Preload API synchronously on boot before any lazy App / store modules evaluate.
installOrchPreloadApi()

const disposeOsFileDropGuard = installOsFileDropCancellationGuard()
import.meta.hot?.dispose(disposeOsFileDropGuard)
const disposeBodyOverlayAttributes = installBodyOverlayAttributes()
import.meta.hot?.dispose(disposeBodyOverlayAttributes)
installAppKeyboardRouter()

const App = lazy(() => import('../App'))

function OrchWebRoot(): React.JSX.Element {
  const t = useTranslate()
  return (
    <RecoverableRenderErrorBoundary
      boundaryId="web.root"
      surface="web-root"
      title={t('app.recoverableError.webTitle', 'Orch web shell hit a renderer error.')}
      description={t(
        'app.recoverableError.webDescription',
        'Retry the workspace shell or refresh the browser tab.'
      )}
    >
      <OrchWorkspaceCoordinator />
      <Suspense fallback={<div className="min-h-dvh bg-background" />}>
        <App />
      </Suspense>
    </RecoverableRenderErrorBoundary>
  )
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <I18nProvider>
    <OrchWebRoot />
  </I18nProvider>
)

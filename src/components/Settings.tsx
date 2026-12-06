import React, { useEffect, useState } from 'react'
import { useAuth } from '../hooks/useAuth'
import { getExecutionSettings, setExecutionEnabled } from '../lib/supabase'
import { Auth } from './Auth'

// Phase 2 (2026-12-05): only the live execution toggle remains. The sector
// filters (fed the archived Scanner) and notification type (never read by any
// server code; no SMS existed) were removed - see archive/README.md.
export const Settings: React.FC = () => {
  const { user, loading: authLoading, signOut } = useAuth()
  const [executionEnabled, setExecutionEnabledState] = useState(false)
  const [executionLoaded, setExecutionLoaded] = useState(false)
  const [executionToggling, setExecutionToggling] = useState(false)
  const [executionError, setExecutionError] = useState<string | null>(null)

  useEffect(() => {
    if (!user) return
    getExecutionSettings()
      .then(settings => setExecutionEnabledState(settings.is_enabled))
      .catch(error => console.error('Error loading execution settings:', error))
      .finally(() => setExecutionLoaded(true))
  }, [user])

  const handleToggleExecution = async () => {
    const next = !executionEnabled
    setExecutionToggling(true)
    setExecutionError(null)
    try {
      await setExecutionEnabled(next)
      setExecutionEnabledState(next)
    } catch (error) {
      console.error('Error updating execution settings:', error)
      setExecutionError(error instanceof Error ? error.message : String(error))
    } finally {
      setExecutionToggling(false)
    }
  }

  if (authLoading) {
    return <div className="p-4"><p className="text-gray-400">Loading...</p></div>
  }

  if (!user) {
    return (
      <div className="p-4">
        <h2 className="text-2xl font-bold text-white mb-4">Settings</h2>
        <p className="text-gray-400 mb-4">Log in to manage automated paper trading.</p>
        <Auth />
      </div>
    )
  }

  return (
    <div className="p-4">
      <div className="flex justify-between items-center mb-6">
        <h2 className="text-2xl font-bold text-white">Settings</h2>
        <div className="flex items-center" style={{ gap: 8 }}>
          <span className="text-xs text-gray-400">{user.email}</span>
          <button onClick={signOut} className="px-3 py-1 bg-gray-700 text-gray-400 rounded text-sm">
            Log Out
          </button>
        </div>
      </div>

      <div className="mb-6">
        <h3 className="text-lg font-bold text-white mb-3">Automated Paper Trading</h3>
        <p className="text-xs text-gray-400 mb-3">
          When enabled, new qualifying signals are automatically entered on Alpaca paper trading.
          Turning this off only stops NEW entries - positions already open keep being monitored
          and protected.
        </p>
        <label className="flex items-center text-white cursor-pointer">
          <input
            type="checkbox"
            checked={executionEnabled}
            disabled={executionToggling || !executionLoaded}
            onChange={handleToggleExecution}
            className="mr-2"
          />
          {executionEnabled ? 'Enabled' : 'Disabled'}
        </label>
        {executionError && <p className="text-sm text-red-400 mt-2">Failed to update: {executionError}</p>}
      </div>
    </div>
  )
}

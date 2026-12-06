import React, { useState } from 'react'
import { Dashboard } from './components/Dashboard'
import { AlertHistory } from './components/AlertHistory'
import { Scoreboard } from './components/Scoreboard'
import { RecapPage } from './components/RecapPage'
import { Settings } from './components/Settings'
import { Splash } from './components/Splash'
import { useFirebase } from './hooks/useFirebase'
import './index.css'

// Phase 2: live alerts, history with ATR outcomes, scoreboard, settings.
// Phase 6: nightly recap page.
// Watchlist/Indicators/Scanner are in archive/src/components.
type Page = 'dashboard' | 'history' | 'scoreboard' | 'recap' | 'settings'

export const App: React.FC = () => {
  const [currentPage, setCurrentPage] = useState<Page>('dashboard')
  const [showSplash, setShowSplash] = useState(true)
  useFirebase()

  const renderPage = () => {
    switch (currentPage) {
      case 'dashboard': return <Dashboard />
      case 'history': return <AlertHistory />
      case 'scoreboard': return <Scoreboard />
      case 'recap': return <RecapPage />
      case 'settings': return <Settings />
      default: return <Dashboard />
    }
  }

  return (
    <div className="min-h-screen bg-black text-white">
      {showSplash && <Splash onDone={() => setShowSplash(false)} />}
      <div className="min-h-[calc(100vh-60px)] pb-20">
        {renderPage()}
      </div>

      <nav className="fixed bottom-0 w-full bg-gray-900 border-t border-gray-700 flex justify-around">
        {(['dashboard', 'history', 'scoreboard', 'recap', 'settings'] as const).map(page => (
          <button
            key={page}
            onClick={() => setCurrentPage(page)}
            className={`flex-1 py-3 text-center ${
              currentPage === page
                ? 'bg-green-600 text-white'
                : 'text-gray-400 hover:text-white'
            }`}
          >
            {page.charAt(0).toUpperCase() + page.slice(1)}
          </button>
        ))}
      </nav>
    </div>
  )
}

export default App

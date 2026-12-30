'use client'

import { AuthProvider } from '@/components/AuthProvider'
import AdminSidebar from '@/components/AdminSidebar'
import SessionMonitor from '@/components/SessionMonitor'
import KofiWidget from '@/components/KofiWidget'
import { usePathname } from 'next/navigation'

export default function AdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const pathname = usePathname()
  const hideNav = pathname?.match(/^\/admin\/projects\/[^/]+\/share/)

  return (
    <AuthProvider requireAuth={true}>
      {/* Column on mobile (top bar above content), row on desktop (rail beside content). */}
      <div className="flex flex-1 min-h-0 flex-col overflow-x-hidden bg-background md:flex-row">
        {!hideNav && <AdminSidebar />}
        <div className="flex flex-1 min-w-0 min-h-0 flex-col">
          {children}
        </div>
        <SessionMonitor />
        <KofiWidget />
      </div>
    </AuthProvider>
  )
}

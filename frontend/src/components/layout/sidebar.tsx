import { useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { LogOut, Gem, ShieldCheck } from 'lucide-react'
import { navSections, sectionForPath } from '@/config/navigation'
import { useAuth } from '@/auth/auth-context'
import { shopifyApi } from '@/lib/api'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

interface SidebarProps {
  collapsed: boolean
  onNavigate?: () => void
}

export function Sidebar({ collapsed, onNavigate }: SidebarProps) {
  const location = useLocation()
  const navigate = useNavigate()
  const { hasPagePermission, currentUser, logout } = useAuth()

  // The chip used to claim "Shopify Connected" unconditionally; it now reads
  // the shell fields of GET /shopify/status once (available to every signed-in
  // user) and says what is actually true.
  const [shopifyChip, setShopifyChip] = useState<'loading' | 'on' | 'off' | 'unknown'>('loading')
  useEffect(() => {
    let cancelled = false
    shopifyApi
      .getStatus()
      .then((s) => {
        if (!cancelled) setShopifyChip(s.configured ? 'on' : 'off')
      })
      .catch(() => {
        if (!cancelled) setShopifyChip('unknown')
      })
    return () => {
      cancelled = true
    }
  }, [])

  const activeSection = sectionForPath(location.pathname)

  // A heading is shown only when at least one of its pages is readable —
  // otherwise clicking it would land on a page RequireModule immediately
  // redirects away from.
  const visibleSections = useMemo(
    () =>
      navSections
        .map((section) => ({
          ...section,
          items: section.items.filter((item) => hasPagePermission(item.path, 'view')),
        }))
        .filter((section) => section.items.length > 0),
    [hasPagePermission],
  )

  const handleLogout = () => {
    logout()
    navigate('/login', { replace: true })
  }

  return (
    <aside
      className={cn(
        'flex h-full flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground transition-[width] duration-200 ease-in-out',
        collapsed ? 'w-[64px]' : 'w-[240px]',
      )}
    >
      <div className={cn('flex items-center gap-3 px-4 pt-5', collapsed && 'justify-center px-0')}>
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[14px] bg-primary text-primary-foreground shadow-sm shadow-primary-600/20 ring-1 ring-champagne/30">
          <Gem className="h-5 w-5 text-primary-foreground" />
        </div>
        {!collapsed && (
          <div className="min-w-0">
            <p className="font-serif text-[19px] font-semibold leading-none tracking-[0.12em] text-foreground">
              OPAL LINE
            </p>
            <div className="mt-1.5 flex items-center gap-1.5">
              <span className="h-px w-4 shrink-0 bg-champagne/70" />
              <p className="truncate text-[9px] font-medium uppercase tracking-[0.16em] text-sidebar-muted">
                Jewellery Billing ERP
              </p>
            </div>
          </div>
        )}
      </div>

      {!collapsed && (
        <div className="mx-4 mt-4 rounded-2xl border border-sidebar-border bg-card px-3.5 py-2.5">
          <p className="text-[11px] font-medium text-sidebar-foreground/70">92.5 Sterling Silver</p>
          <p
            className={cn(
              'mt-0.5 text-[11px]',
              shopifyChip === 'on' ? 'text-primary-600' : 'text-muted-foreground',
            )}
          >
            {shopifyChip === 'on'
              ? 'Ecommerce · Shopify Connected'
              : shopifyChip === 'off'
                ? 'Ecommerce · Shopify not configured'
                : shopifyChip === 'loading'
                  ? 'Ecommerce · Checking Shopify…'
                  : 'Ecommerce · Shopify status unavailable'}
          </p>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 py-5">
        <TooltipProvider delayDuration={300}>
          <nav className="space-y-1.5">
            {visibleSections.map((section) => {
              const active = activeSection?.label === section.label
              // The heading opens the section's first page this user may see.
              const target = section.items[0]?.path ?? section.path
              const content = (
                <Link
                  to={target}
                  onClick={onNavigate}
                  aria-current={active ? 'page' : undefined}
                  className={cn(
                    'group relative flex items-center gap-3 rounded-full px-3.5 py-2.5 text-[14px] font-medium transition-all duration-150',
                    collapsed && 'justify-center px-0 py-2.5',
                    active
                      ? 'bg-sidebar-active text-sidebar-active-foreground shadow-sm shadow-primary-600/20'
                      : 'text-sidebar-foreground/80 hover:bg-sidebar-hover hover:text-primary-700',
                  )}
                >
                  <section.icon
                    className={cn(
                      'h-[18px] w-[18px] shrink-0 transition-colors',
                      active ? 'text-sidebar-active-foreground' : 'text-sidebar-muted group-hover:text-primary-700',
                    )}
                  />
                  {!collapsed && <span className="truncate">{section.label}</span>}
                </Link>
              )
              return collapsed ? (
                <Tooltip key={section.label}>
                  <TooltipTrigger asChild>{content}</TooltipTrigger>
                  <TooltipContent side="right">{section.label}</TooltipContent>
                </Tooltip>
              ) : (
                <div key={section.label}>{content}</div>
              )
            })}
          </nav>
        </TooltipProvider>
      </div>

      <div className="border-t border-sidebar-border p-4">
        <div className="mb-2 flex items-center gap-2.5 rounded-2xl border border-sidebar-border bg-card px-3 py-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-[10px] font-bold text-primary-foreground">
            {currentUser ? currentUser.name.split(' ').map((p) => p[0]).join('').slice(0, 2) : '?'}
          </div>
          {!collapsed && (
            <div className="min-w-0 flex-1 leading-tight">
              <p className="truncate text-[12px] font-semibold text-sidebar-foreground">{currentUser?.name ?? '—'}</p>
              <p className="flex items-center gap-1 truncate text-[10.5px] text-sidebar-muted">
                <ShieldCheck className="h-3 w-3 shrink-0" /> {currentUser?.role ?? '—'}
              </p>
            </div>
          )}
        </div>
        <button
          onClick={handleLogout}
          className={cn(
            'flex w-full items-center gap-3 rounded-full px-3.5 py-2.5 text-[14px] font-medium text-sidebar-muted transition-colors hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/40 dark:hover:text-red-400',
            collapsed && 'justify-center px-0',
          )}
        >
          <LogOut className="h-[18px] w-[18px] shrink-0" />
          {!collapsed && <span>Logout</span>}
        </button>
      </div>
    </aside>
  )
}

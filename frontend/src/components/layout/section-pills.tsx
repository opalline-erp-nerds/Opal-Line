import { useContext } from 'react'
import { Link, useInRouterContext, useLocation } from 'react-router-dom'
import { AuthContext } from '@/auth/auth-context'
import { isNavItemActive, sectionForPath } from '@/config/navigation'
import { cn } from '@/lib/utils'

interface SectionPillsProps {
  className?: string
}

/**
 * Every page of the current section as one compact, single-line row.
 *
 * PageHeader renders this directly under each page title, so the bar follows
 * the user through every sub-page while the sidebar keeps only the eight
 * section headings. It is driven entirely by `navSections`.
 */
export function SectionPills({ className }: SectionPillsProps) {
  // PageHeader is also server-rendered by presentational views in tests that
  // provide no router. Bailing out there keeps those renders working instead
  // of letting useLocation throw.
  if (!useInRouterContext()) return null
  return <SectionPillsRow className={className} />
}

function SectionPillsRow({ className }: SectionPillsProps) {
  const { pathname } = useLocation()
  // Not useAuth(): the same server-render tests mount pages without an
  // AuthProvider. Without one, show everything rather than crash — inside the
  // app the provider always exists, so permissions still filter the bar.
  const auth = useContext(AuthContext)
  const section = sectionForPath(pathname)
  if (!section) return null

  const items = section.items.filter(
    (item) => !auth || auth.hasPagePermission(item.path, 'view'),
  )
  if (items.length === 0) return null

  // One pill is active: the LONGEST item path that owns the URL. Prefix
  // matching alone lit up both "Product list" (/products) and "Add product"
  // (/products/new) on the add page.
  const activePath = items
    .filter((item) => isNavItemActive(pathname, item.path))
    .reduce<string | null>((best, item) => (!best || item.path.length > best.length ? item.path : best), null)

  return (
    <nav
      aria-label={`${section.label} pages`}
      // No wrapping and no truncation: full labels in one row, which scrolls
      // sideways only when the window is too narrow to fit them.
      className={cn(
        'no-print flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-1 [scrollbar-width:thin]',
        className,
      )}
    >
      {items.map((item) => {
        const active = item.path === activePath
        const Icon = item.icon
        return (
          <Link
            key={item.path}
            to={item.path}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-[12px] font-medium shadow-sm transition-colors',
              active
                ? 'border-primary bg-primary text-primary-foreground'
                : 'border-border/70 bg-card text-muted-foreground hover:border-primary-200 hover:bg-primary-50 hover:text-primary-700',
            )}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" />
            {item.title}
          </Link>
        )
      })}
    </nav>
  )
}

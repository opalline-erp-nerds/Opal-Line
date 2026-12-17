import * as React from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'

export interface SelectOption {
  label: string
  value: string
  /** Renders a greyed-out option that cannot be picked (e.g. the location already chosen on the other side). */
  disabled?: boolean
}

export interface SelectProps
  extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange' | 'value' | 'children'> {
  options: SelectOption[]
  value?: string
  onValueChange?: (value: string) => void
  placeholder?: string
}

/**
 * Custom listbox instead of a native <select>.
 * The native dropdown popup is painted by the operating system and ignores
 * page CSS, so its hover/selected highlight stays blue. This listbox uses
 * role="option" elements that the global green highlight in index.css styles.
 */
const Select = React.forwardRef<HTMLButtonElement, SelectProps>(
  ({ className, options, value, onValueChange, placeholder, disabled, ...props }, ref) => {
    const selectedValue = value ?? ''
    const selectedIndex = options.findIndex((o) => o.value === selectedValue)
    const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined

    const [open, setOpen] = React.useState(false)
    const [activeIndex, setActiveIndex] = React.useState(selectedIndex)
    const [rect, setRect] = React.useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null)
    const triggerRef = React.useRef<HTMLButtonElement | null>(null)
    const listRef = React.useRef<HTMLDivElement | null>(null)
    const optionRefs = React.useRef<Array<HTMLButtonElement | null>>([])

    const setTriggerRef = (node: HTMLButtonElement | null) => {
      triggerRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    }

    const updatePosition = React.useCallback(() => {
      const el = triggerRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      const gap = 4
      const spaceBelow = window.innerHeight - r.bottom - gap - 8
      const spaceAbove = r.top - gap - 8
      const placeAbove = spaceBelow < 180 && spaceAbove > spaceBelow
      const maxHeight = Math.max(120, placeAbove ? spaceAbove : spaceBelow)
      setRect({
        top: placeAbove ? Math.max(8, r.top - gap - Math.min(maxHeight, 320)) : r.bottom + gap,
        left: r.left,
        width: r.width,
        maxHeight: Math.min(maxHeight, 320),
      })
    }, [])

    const close = React.useCallback((focusTrigger = false) => {
      setOpen(false)
      if (focusTrigger) triggerRef.current?.focus()
    }, [])

    React.useEffect(() => {
      if (!open) return
      updatePosition()
      const onPointerDown = (event: MouseEvent | TouchEvent) => {
        const target = event.target as Node
        if (triggerRef.current?.contains(target)) return
        if (listRef.current?.contains(target)) return
        close()
      }
      const onWindowChange = () => close()
      document.addEventListener('mousedown', onPointerDown)
      document.addEventListener('touchstart', onPointerDown)
      window.addEventListener('resize', onWindowChange)
      window.addEventListener('scroll', onWindowChange, true)
      return () => {
        document.removeEventListener('mousedown', onPointerDown)
        document.removeEventListener('touchstart', onPointerDown)
        window.removeEventListener('resize', onWindowChange)
        window.removeEventListener('scroll', onWindowChange, true)
      }
    }, [open, updatePosition, close])

    React.useEffect(() => {
      if (!open || !rect) return
      optionRefs.current[activeIndex]?.focus()
      optionRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' })
    }, [open, rect, activeIndex])

    const openList = (startIndex?: number) => {
      if (disabled) return
      setActiveIndex(startIndex ?? (selectedIndex >= 0 ? selectedIndex : options.findIndex((o) => !o.disabled)))
      setRect(null)
      setOpen(true)
    }

    const choose = (option: SelectOption) => {
      if (option.disabled) return
      onValueChange?.(option.value)
      close(true)
    }

    const move = (step: 1 | -1) => {
      if (options.length === 0) return
      let next = activeIndex
      for (let i = 0; i < options.length; i += 1) {
        next = (next + step + options.length) % options.length
        if (!options[next].disabled) {
          setActiveIndex(next)
          return
        }
      }
    }

    const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        if (!open) openList()
      } else if (event.key === 'Escape' && open) {
        event.preventDefault()
        close(true)
      }
      props.onKeyDown?.(event)
    }

    const onListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        move(1)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        move(-1)
      } else if (event.key === 'Home') {
        event.preventDefault()
        setActiveIndex(options.findIndex((o) => !o.disabled))
      } else if (event.key === 'End') {
        event.preventDefault()
        const end = [...options].reverse().findIndex((o) => !o.disabled)
        setActiveIndex(end >= 0 ? options.length - 1 - end : 0)
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        const option = options[activeIndex]
        if (option) choose(option)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        close(true)
      } else if (event.key === 'Tab') {
        close()
      }
    }

    const { onKeyDown: _ignoredKeyDown, ...buttonProps } = props

    return (
      <div className="relative">
        <button
          ref={setTriggerRef}
          type="button"
          disabled={disabled}
          aria-haspopup="listbox"
          aria-expanded={open}
          className={cn(
            'h-9 w-full cursor-pointer appearance-none rounded-lg border border-border bg-card px-3 pr-8 text-left text-sm shadow-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/25 focus-visible:border-primary/50 disabled:cursor-not-allowed disabled:opacity-50',
            className,
          )}
          onClick={() => (open ? close() : openList())}
          onKeyDown={onTriggerKeyDown}
          {...buttonProps}
        >
          <span className={cn('block truncate', !selected && 'text-muted-foreground')}>
            {selected ? selected.label : placeholder ?? ''}
          </span>
        </button>
        <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        {open && rect
          ? createPortal(
              <div
                ref={listRef}
                role="listbox"
                tabIndex={-1}
                onKeyDown={onListKeyDown}
                style={{
                  position: 'fixed',
                  top: rect.top,
                  left: rect.left,
                  width: rect.width,
                  maxHeight: rect.maxHeight,
                  zIndex: 300,
                  // A modal dialog sets pointer-events: none on <body>. This list
                  // is portalled to <body>, so it must opt back in or clicks pass
                  // through to the dialog behind it.
                  pointerEvents: 'auto',
                }}
                onPointerDown={(e) => e.stopPropagation()}
                className="overflow-auto rounded-lg border border-border bg-popover p-1 text-sm text-popover-foreground shadow-popover outline-none"
              >
                {options.map((o, index) => (
                  <button
                    key={o.value}
                    ref={(node) => {
                      optionRefs.current[index] = node
                    }}
                    type="button"
                    role="option"
                    aria-selected={o.value === selectedValue}
                    disabled={o.disabled}
                    tabIndex={-1}
                    className="flex w-full cursor-pointer select-none items-center rounded-sm px-2.5 py-1.5 text-left text-sm outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => choose(o)}
                  >
                    {o.label}
                  </button>
                ))}
              </div>,
              document.body,
            )
          : null}
      </div>
    )
  },
)
Select.displayName = 'Select'

export { Select }

import { Theme, Tooltip as RadixTooltip, IconButton, Slot, useThemeContext } from '@radix-ui/themes'
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import '@radix-ui/themes/styles.css'
import './theme.css'

// Blush.tsx binds Radix controls to the shared Blush theme and brand.
// Both preview hosts use the same provider, including menus mounted
// outside the component tree, to keep focus indicators and typography consistent.
//
// Switching windows can interrupt a hover without delivering pointerleave.
// A shared counter invalidates both visible labels and delayed requests on
// every interruption. Only a new interaction with the trigger can open the
// next label. Keeping the trigger mounted preserves keyboard focus, attached
// refs and the state of any dialog or menu sharing the same button.

const HintSession = createContext(0)

/** ThemeSync commits Radix appearance changes before paint and freezes CSS
 * transitions during the switch so backgrounds, labels and portaled controls
 * flip on the same frame. Initial mount only mirrors color-scheme without
 * adding the transition freeze class. Rapid toggles cancel any queued frame
 * cleanup, and unmount always removes the root marker. */
function ThemeSync({ dark }: { dark: boolean /* Selected preview appearance */ }) {
  const { appearance, onAppearanceChange } = useThemeContext()
  const target = dark ? 'dark' : 'light'
  const committed = useRef(target)
  const frame = useRef<number>(undefined)

  useLayoutEffect(() => {
    const root = document.documentElement
    if (appearance !== target) {
      if (frame.current !== undefined) {
        cancelAnimationFrame(frame.current)
        frame.current = undefined
      }
      // Freeze CSS transitions before Radix commits the opposite theme class
      // so neither custom rules nor Radix built-ins start color interpolations.
      root.classList.add('theme-switching')
      onAppearanceChange(target)
      return
    }
    root.style.colorScheme = target
    if (committed.current === target) return
    committed.current = target
    // Force a style flush while theme-switching is still active so elements
    // settle on the new palette before transitions are re-enabled next frame.
    void root.offsetHeight
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined
      root.classList.remove('theme-switching')
    })
  }, [appearance, onAppearanceChange, target])

  useEffect(() => () => {
    if (frame.current !== undefined) cancelAnimationFrame(frame.current)
    document.documentElement.classList.remove('theme-switching')
  }, [])

  return null
}

// @project-doc docs/interfaces/frontend_ui_specification.md#color_tokens
/** BlushTheme supplies the selected palette to all nested controls. */
export function BlushTheme({ dark, children }: {
  dark: boolean // Selected preview appearance
  children: ReactNode // Content sharing this palette
}) {
  const [session, reset] = useState(0)
  useEffect(() => {
    /** dismiss expires hints even when the cursor leaves over another app. */
    function dismiss() { reset(previous => previous + 1) }
    window.addEventListener('blur', dismiss)
    document.addEventListener('visibilitychange', dismiss)
    return () => {
      window.removeEventListener('blur', dismiss)
      document.removeEventListener('visibilitychange', dismiss)
    }
  }, [])
  return <Theme accentColor="blue" grayColor="slate" radius="large" appearance={dark ? 'dark' : 'light'}>
    <ThemeSync dark={dark}/>
    <HintSession.Provider value={session}>{children}</HintSession.Provider>
  </Theme>
}

/** Tooltip associates Radix's delayed open request with its original input.
 * Capture runs before the trigger handles pointer movement or keyboard focus.
 * Slot passes through the original element without adding a layout wrapper. */
export function Tooltip({ children, ...props }: Pick<ComponentProps<typeof RadixTooltip>,
  'content' | 'children' | 'className' | 'delayDuration' | 'disableHoverableContent'>) {
  const session = useContext(HintSession)
  const interaction = useRef<number>(undefined)
  const [opened, setOpened] = useState<number>()
  /** remember marks the start of a fresh hover or focus request. */
  function remember() { interaction.current = session }
  return <RadixTooltip {...props} open={opened === session}
    onOpenChange={open => setOpened(open ? interaction.current : undefined)}>
    <Slot onPointerMoveCapture={remember} onFocusCapture={remember}>{children}</Slot>
  </RadixTooltip>
}

/** Brand renders the BlushAgent mark beside an accessible text label. */
export function Brand({ size }: { size: number /* CSS pixels */ }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 512 512">
    <rect width="512" height="512" rx="136" fill="var(--brand)" />
    <path d="M151 144V368" fill="none" stroke="var(--on-brand)" strokeWidth="64" strokeLinecap="round" />
    <circle cx="273" cy="280" r="88" fill="none" stroke="var(--on-brand)" strokeWidth="64" />
  </svg>
}

/** IconAction shares its spoken name with the visible tooltip.
 * Icon labels contain no interactive content. Release the previous label
 * as soon as the pointer moves to another control, including across panels. */
export function IconAction({ label, tooltip, ...props }: ComponentProps<typeof IconButton> & {
  label: string // Action name without icon
  tooltip?: Pick<ComponentProps<typeof Tooltip>, 'className' | 'delayDuration' | 'disableHoverableContent'> // Portaled hint behavior
}) {
  return <Tooltip content={label} delayDuration={250} disableHoverableContent {...tooltip}>
    <IconButton type="button" color="gray" variant="ghost" aria-label={label} {...props} />
  </Tooltip>
}

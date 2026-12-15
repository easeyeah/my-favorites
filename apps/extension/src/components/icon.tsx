import { iconPaths, type IconName } from '@mf/shared'

export function Icon({ name, size = 15, className = '' }: { name: IconName; size?: number; className?: string }) {
    return (
        <svg aria-hidden="true" data-icon={name} className={`inline-block shrink-0 align-[-0.16em] ${className}`}
            width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
            <path d={iconPaths[name]} />
        </svg>
    )
}

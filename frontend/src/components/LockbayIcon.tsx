export interface LockbayIconProps {
  readonly size?: number;
  readonly resolvedTheme?: "dark" | "light";
  readonly className?: string;
}

export function LockbayIcon({
  size = 22,
  resolvedTheme = "dark",
  className = "",
}: LockbayIconProps) {
  const isLight = resolvedTheme === "light";
  const tileBg = isLight ? "#FFFFFF" : "#181615";
  const tileStroke = isLight ? "#CFC9C0" : "#332F2B";
  const bayStroke = isLight ? "#1C1917" : "#F2F0ED";
  const lockAccent = isLight ? "#2E6F95" : "#6FA6C9";
  const keyhole = isLight ? "#FFFFFF" : "#0E0D0C";

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      role="img"
      aria-label="Lockbay"
      data-lockbay-icon="true"
      className={`shrink-0 ${className}`}
    >
      <rect
        x="1.5"
        y="1.5"
        width="21"
        height="21"
        rx="5.5"
        fill={tileBg}
        stroke={tileStroke}
        strokeWidth="1"
      />
      <path
        d="M6.8 6.4V16.1C6.8 16.9 7.45 17.55 8.25 17.55H15.75C16.55 17.55 17.2 16.9 17.2 16.1V11.4"
        stroke={bayStroke}
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M10.1 10.9V8.55C10.1 7.15 11.25 6.0 12.65 6.0C14.05 6.0 15.2 7.15 15.2 8.55V10.9"
        stroke={lockAccent}
        strokeWidth="1.75"
        strokeLinecap="round"
      />
      <rect x="9.6" y="10.8" width="6.1" height="4.0" rx="1.2" fill={lockAccent} />
      <circle cx="12.65" cy="12.8" r="0.9" fill={keyhole} />
    </svg>
  );
}

import { cn } from "@/lib/utils";

type BookifyLogoProps = {
  className?: string;
};

/**
 * Stacked Folio (6A) brand mark used across the sidebar, mobile bar, and navbar.
 * Matches `app/icon.svg`, `app/favicon.ico`, and `app/apple-icon.png`.
 */
export function BookifyLogo({ className }: BookifyLogoProps) {
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={cn("size-6 shrink-0", className)}
    >
      <rect
        x="0.5"
        y="0.5"
        width="31"
        height="31"
        rx="7.5"
        className="fill-[#ededef] stroke-[#d4d4d8] dark:fill-[#18181b] dark:stroke-[#303036]"
        strokeWidth="1"
      />
      <rect
        x="11.5"
        y="6"
        width="13.5"
        height="17"
        rx="2.6"
        className="fill-[#18181b]/[0.22] dark:fill-[#ededef]/[0.32]"
      />
      <rect
        x="7"
        y="9"
        width="13.5"
        height="17"
        rx="2.6"
        className="fill-[#18181b] dark:fill-[#ededef]"
      />
      <circle cx="16.8" cy="13.6" r="1.9" fill="#6e8bff" />
    </svg>
  );
}

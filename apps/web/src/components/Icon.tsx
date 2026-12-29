const glyphs = {
  STUDENT: <path d="m2 9 10-5 10 5-10 5-10-5Zm4 2v5c3.5 3.3 8.5 3.3 12 0v-5m4-2v6" />,
  TEACHER: <path d="M3 4h18M5 4v12h14V4M12 16v4m-4 1 4-3 4 3M8 12l3-3 2 1 3-3" />,
  TA: (
    <>
      <path d="M14 12H8l-4 3V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v5a2 2 0 0 1-2 2Z" />
      <path d="M8 16v1a1 1 0 0 0 1 1h7l4 3V10a1 1 0 0 0-1-1M7.5 8h5" />
    </>
  ),
  SCHOOL_ADMIN: <path d="m2.5 8 9.5-5 9.5 5h-19ZM5 19V11m5 8V11m4 8V11m5 8V11M2.5 21h19" />,
  PLATFORM_OPS: (
    <>
      <path d="M3 7h4m4 0h10M3 17h10m4 0h4" />
      <circle cx="9" cy="7" r="2" />
      <circle cx="15" cy="17" r="2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5" />
    </>
  ),
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8Z" />,
  arrow: <path d="M4 12h15m-6-6 6 6-6 6" />,
  check: <path d="m5 12 4 4L19 6" />,
  key: (
    <>
      <circle cx="8" cy="10" r="4.5" />
      <path d="m12 12 7 7 2-2-2-2 1-1-2-2-1 1-3-3" />
    </>
  ),
  eye: (
    <>
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  eyeOff: (
    <path d="m3 3 18 18M9.5 5.4A11 11 0 0 1 12 5c6.4 0 10 7 10 7a19 19 0 0 1-3.2 4M15 18.5c-1 .4-2 .5-3 .5-6.4 0-10-7-10-7a18 18 0 0 1 3.4-4.2" />
  ),
};

export function Icon({ name }: { name: keyof typeof glyphs }) {
  return (
    <svg
      aria-hidden="true"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {glyphs[name]}
    </svg>
  );
}

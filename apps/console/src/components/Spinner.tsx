export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <span
      aria-hidden="true"
      className="inline-block shrink-0 animate-spin rounded-full border-2 border-solid border-base-content/10 border-t-primary-text motion-reduce:animate-none"
      style={{ width: size, height: size }}
    />
  );
}

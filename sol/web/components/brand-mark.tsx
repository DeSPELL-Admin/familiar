/**
 * The Familiar brand mark: the block "F" on its navy tile (familiar-icon-dark). Brand spots only; the agents keep
 * their own faces (characters.tsx).
 */
export function BrandMark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 200 200" aria-hidden="true" data-brand-mark="">
      <rect width="200" height="200" rx="48" fill="#242438" />
      <rect x="41" y="41" width="34" height="34" rx="8" fill="#F2C14E" />
      <rect x="83" y="41" width="34" height="34" rx="8" fill="#F2C14E" />
      <rect x="125" y="41" width="34" height="34" rx="8" fill="#F2C14E" />
      <rect x="41" y="83" width="34" height="34" rx="8" fill="#A99CF5" />
      <rect x="83" y="83" width="34" height="34" rx="8" fill="#A99CF5" />
      <rect x="41" y="125" width="34" height="34" rx="8" fill="#FF8A3D" />
    </svg>
  );
}

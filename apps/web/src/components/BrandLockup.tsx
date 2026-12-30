import { BUILTIN_SCHOOL_LOGO_URL } from '../brand.js';
import { COPY } from '@campus-ai/shared';
import schoolLight from '../assets/brand/bfa-school-logo-light.png';
import schoolDark from '../assets/brand/bfa-school-logo-dark.png';
import academyLight from '../assets/brand/cari-academy-logo-light.png';
import academyDark from '../assets/brand/cari-academy-logo-dark.png';

type Props = { logoUrl: string; className: string; alt?: string };
export function BrandLockup({ logoUrl, className, alt }: Props) {
  const label = alt?.trim() || COPY.brand.logoAlt;
  if (logoUrl === BUILTIN_SCHOOL_LOGO_URL)
    return (
      <span className="school-emblem">
        <img className={className} src={schoolLight} alt={label} />
        <img className={className} src={schoolDark} alt={label} />
      </span>
    );
  if (logoUrl) return <img className={className} src={logoUrl} alt={label} />;
  return (
    <span className="institution-pair">
      {[
        [schoolLight, academyLight],
        [schoolDark, academyDark],
      ].map(([school, academy], i) => (
        <span className={i ? 'on-dark' : 'on-light'} key={school}>
          <img src={school} alt={COPY.brand.school} />
          <img src={academy} alt={COPY.brand.academy} />
        </span>
      ))}
    </span>
  );
}

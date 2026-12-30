import { COPY } from '@campus-ai/shared';
import schoolLight from '../assets/brand/bfa-school-logo-light.png';
import schoolDark from '../assets/brand/bfa-school-logo-dark.png';
import academyLight from '../assets/brand/cari-academy-logo-light.png';
import academyDark from '../assets/brand/cari-academy-logo-dark.png';

export function BrandLockup({ logoUrl, className }: { logoUrl: string; className: string }) {
  if (logoUrl) return <img className={className} src={logoUrl} alt={COPY.brand.logoAlt} />;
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

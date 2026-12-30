import { COPY } from '@campus-ai/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { it, expect } from 'vitest';
import { BrandLockup } from './BrandLockup.js';
it('pairs both official marks in each theme', () => {
  const html = renderToStaticMarkup(<BrandLockup logoUrl="" className="brand-logo" />);
  for (const theme of ['light', 'dark']) {
    const pair = html.split('class="on-' + theme + '"')[1]?.split('</span>')[0];
    expect(pair).toContain('bfa-school-logo-' + theme);
    expect(pair).toContain('cari-academy-logo-' + theme);
    expect(pair).toContain(COPY.brand.school);
    expect(pair).toContain(COPY.brand.academy);
  }
});
it('replaces the pair with one custom logo', () => {
  const html = renderToStaticMarkup(<BrandLockup logoUrl="/school.png" className="brand-logo" />);
  expect(html.match(/<img/g)).toHaveLength(1);
  expect(html).toContain(COPY.brand.logoAlt);
  expect(html).toContain('/school.png');
  expect(html).not.toContain('institution-pair');
});

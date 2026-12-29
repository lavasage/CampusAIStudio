import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { COPY } from '@campus-ai/shared';
import {
  BRAND_STORAGE_KEY,
  BUILTIN_CAMPUS_BG_URL,
  BUILTIN_SCHOOL_LOGO_URL,
  DEFAULT_BRAND_CONFIG,
  deployedBrand,
  isBrandCustomized,
  isSafeAccentColor,
  isSafeBrandAssetUrl,
  isSmsLoginEnabled,
  loadBrandConfig,
  resetBrandConfig,
  resolveBrandTitle,
  sanitizeBrandConfig,
  saveBrandConfig,
} from './brand.js';

function createMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

describe('restorable brand configuration and assets (REQ-016)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps all three built-in image assets present and selectable as optional brand presets', () => {
    for (const rel of [
      './assets/bfa-logo-horizontal.png',
      './assets/bfa-campus-concept.jpg',
      '../public/favicon.png',
    ]) {
      const filePath = fileURLToPath(new URL(rel, import.meta.url));
      expect(statSync(filePath).size, rel).toBeGreaterThan(0);
    }
    expect(isSafeBrandAssetUrl(BUILTIN_SCHOOL_LOGO_URL)).toBe(true);
    expect(isSafeBrandAssetUrl(BUILTIN_CAMPUS_BG_URL)).toBe(true);

    const withCampusPresets = deployedBrand({
      VITE_CAS_LOGO: 'campus',
      VITE_CAS_BACKGROUND: 'campus',
    });
    expect(withCampusPresets.logoUrl).toBe(BUILTIN_SCHOOL_LOGO_URL);
    expect(withCampusPresets.backgroundUrl).toBe(BUILTIN_CAMPUS_BG_URL);
  });

  it('defaults to pure solid background, full platform name and light teaching defaults', () => {
    expect(DEFAULT_BRAND_CONFIG.backgroundUrl).toBe('');
    expect(DEFAULT_BRAND_CONFIG.logoUrl).toBe('');
    expect(DEFAULT_BRAND_CONFIG.accentColor).toBe('');
    expect(DEFAULT_BRAND_CONFIG.smsLoginEnabled).toBe(true);
    expect(isBrandCustomized({ ...DEFAULT_BRAND_CONFIG })).toBe(false);
    expect(resolveBrandTitle({ ...DEFAULT_BRAND_CONFIG })).toBe(COPY.brand.documentTitle);
    expect(COPY.brand.product).toBe(
      '\u5de5\u7a0b\u4e2d\u5fc3\u9879\u76ee\u5236 AI \u5f71\u50cf\u521b\u4f5c\u5b9e\u8df5\u5e73\u53f0',
    );
    expect(resolveBrandTitle({ ...DEFAULT_BRAND_CONFIG }, { ops: true, path: '/ops' })).toBe(
      COPY.ops.title,
    );
    expect(resolveBrandTitle({ ...DEFAULT_BRAND_CONFIG }, { ops: true, path: '/ops/login' })).toBe(
      COPY.ops.login,
    );
  });

  it('validates asset URLs and hex brand accent colors strictly', () => {
    expect(isSafeBrandAssetUrl('')).toBe(true);
    expect(isSafeBrandAssetUrl('https://school.example.edu/logo.png')).toBe(true);
    expect(isSafeBrandAssetUrl('/assets/custom.webp')).toBe(true);
    expect(isSafeBrandAssetUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);

    expect(isSafeBrandAssetUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeBrandAssetUrl('data:text/html;base64,PHNjcmlwdD4=')).toBe(false);
    expect(isSafeBrandAssetUrl('//evil.example/logo.png')).toBe(false);
    expect(isSafeBrandAssetUrl('https://school.example/a.png")')).toBe(false);

    expect(isSafeAccentColor('')).toBe(true);
    expect(isSafeAccentColor('#1d4ed8')).toBe(true);
    expect(isSafeAccentColor('#AABBCC')).toBe(true);
    expect(isSafeAccentColor('red')).toBe(false);
    expect(isSafeAccentColor('#123')).toBe(false);
  });

  it('saves, loads, toggles SMS login and cleanly restores default brand config', () => {
    const storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);

    expect(loadBrandConfig()).toEqual(DEFAULT_BRAND_CONFIG);
    expect(isSmsLoginEnabled(DEFAULT_BRAND_CONFIG, {})).toBe(true);
    expect(isSmsLoginEnabled(DEFAULT_BRAND_CONFIG, { VITE_CAS_SMS_LOGIN: '0' })).toBe(false);

    const saved = saveBrandConfig({
      schoolName: '  Demo Academy  ',
      productName: '  Studio Lab  ',
      logoUrl: 'https://school.example/logo.png',
      backgroundUrl: '/bg/campus.jpg',
      themeMode: 'dark',
      accentPreset: 'cobalt',
      accentColor: '#1D4ED8',
      smsLoginEnabled: false,
    });
    expect(isBrandCustomized(saved)).toBe(true);
    expect(saved).toEqual({
      schoolName: 'Demo Academy',
      productName: 'Studio Lab',
      logoUrl: 'https://school.example/logo.png',
      backgroundUrl: '/bg/campus.jpg',
      themeMode: 'dark',
      accentPreset: 'cobalt',
      accentColor: '#1d4ed8',
      smsLoginEnabled: false,
    });
    expect(isSmsLoginEnabled(saved, {})).toBe(false);
    expect(storage.getItem(BRAND_STORAGE_KEY)).toBeTruthy();
    expect(loadBrandConfig()).toEqual(saved);
    expect(resolveBrandTitle(saved)).toBe('Studio Lab · Demo Academy');

    const restored = resetBrandConfig();
    expect(restored).toEqual(DEFAULT_BRAND_CONFIG);
    expect(storage.getItem(BRAND_STORAGE_KEY)).toBeNull();
    expect(loadBrandConfig()).toEqual(DEFAULT_BRAND_CONFIG);
  });

  it('sanitizes malformed stored payloads back to safe defaults', () => {
    expect(
      sanitizeBrandConfig({
        schoolName: 123,
        logoUrl: 'javascript:evil()',
        backgroundUrl: 'data:text/html;base64,AA==',
        themeMode: 'neon',
        accentPreset: 'unknown',
        accentColor: 'expression(1)',
        smsLoginEnabled: 'invalid',
      }),
    ).toEqual(DEFAULT_BRAND_CONFIG);
  });
});

it('loads a school and department without a tenant picker and filters an invalid background', () => {
  expect(
    deployedBrand({
      VITE_CAS_SCHOOL_NAME: 'Test campus',
      VITE_CAS_COLLEGE_NAME: 'Design',
      VITE_CAS_PRODUCT_NAME: 'Studio',
      VITE_CAS_BACKGROUND: 'javascript:bad',
      VITE_CAS_LOGO: '/a.png',
      VITE_CAS_THEME: 'dark',
      VITE_CAS_ACCENT_COLOR: '#0f766e',
      VITE_CAS_SMS_LOGIN: '0',
    }),
  ).toMatchObject({
    schoolName: 'Test campus · Design',
    productName: 'Studio',
    backgroundUrl: '',
    logoUrl: '/a.png',
    themeMode: 'dark',
    accentColor: '#0f766e',
    smsLoginEnabled: false,
  });
});

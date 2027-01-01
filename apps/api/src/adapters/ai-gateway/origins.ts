import { isIP } from 'node:net';

const official = 'https://ark.cn-beijing.volces.com/api/v3';
const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

export function arkOrigins(env: NodeJS.ProcessEnv) {
  const baseUrl = (env.VOLC_ARK_BASE_URL ?? official).replace(/\/+$/, '');
  const fixture =
    process.env.NODE_ENV === 'test' &&
    (baseUrl === 'https://ark.example.test' || baseUrl === 'https://ark.example.test/api/v3');
  if (baseUrl !== official && !fixture) throw new Error('Invalid VOLC_ARK_BASE_URL');
  if (fixture && env.CAS_ARK_ARTIFACT_HOSTS === undefined) return { baseUrl };
  const hosts = env.CAS_ARK_ARTIFACT_HOSTS?.split(',').map((s) => s.trim().toLowerCase());
  if (
    !hosts?.length ||
    hosts.some(
      (host) =>
        host.length > 253 ||
        !hostname.test(host) ||
        host.endsWith('.localhost') ||
        isIP(host) ||
        URL.parse('https://' + host)?.hostname !== host,
    )
  )
    throw new Error('Invalid or missing CAS_ARK_ARTIFACT_HOSTS');
  return { baseUrl, hosts: new Set(hosts) };
}

export function allowedArkArtifact(hosts: ReadonlySet<string>, value: string) {
  const url = URL.parse(value);
  return (
    !!url &&
    url.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    hosts.has(url.hostname)
  );
}

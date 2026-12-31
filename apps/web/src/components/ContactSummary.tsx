import { COPY } from '@campus-ai/shared';
import type { AuthSecurityView } from '../adapters/auth-contracts.js';
const secCopy = COPY.campus.security;
export function ContactSummary({ security }: { security: AuthSecurityView }) {
  return (
    <section className="sec-card">
      <h3>{secCopy.contactsTitle}</h3>
      {security.contacts.length > 0 ? (
        <ul className="sec-contact-list">
          {security.contacts.map((item) => (
            <li key={item.channel + ':' + item.masked}>
              <span className="sec-pill">{secCopy.channelLabels[item.channel]}</span>
              <strong>{item.masked}</strong>
            </li>
          ))}
        </ul>
      ) : (
        <p className="sec-muted">{secCopy.noContacts}</p>
      )}
      <div className="sec-channels">
        <span>{secCopy.channelsStatusTitle}</span>
        <span className={'sec-pill ' + (security.channels.sms ? 'good' : 'muted')}>
          {secCopy.channelLabels.SMS} ·{' '}
          {security.channels.sms ? secCopy.channelAvailable : secCopy.channelUnavailable}
        </span>
        <span className={'sec-pill ' + (security.channels.email ? 'good' : 'muted')}>
          {secCopy.channelLabels.EMAIL} ·{' '}
          {security.channels.email ? secCopy.channelAvailable : secCopy.channelUnavailable}
        </span>
      </div>
    </section>
  );
}

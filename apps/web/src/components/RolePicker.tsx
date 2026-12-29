import { COPY, type Role } from '@campus-ai/shared';
import { Icon } from './Icon.js';

const campusRoles = ['STUDENT', 'TEACHER', 'TA', 'SCHOOL_ADMIN'] as const satisfies readonly Role[];

export type CampusRole = (typeof campusRoles)[number];

type RolePickerProps = {
  role: CampusRole;
  disabled: boolean;
  onSelect: (role: CampusRole) => void;
};

export function RolePicker({ role, disabled, onSelect }: RolePickerProps) {
  return (
    <section className="role-picker" aria-labelledby="roles-title">
      <h1 id="roles-title">{COPY.login.chooseRole}</h1>
      <div className="role-grid">
        {campusRoles.map((option) => (
          <button
            key={option}
            className="role-tile"
            type="button"
            disabled={disabled}
            aria-pressed={role === option}
            aria-controls="role-login"
            aria-labelledby={`name-${option}`}
            onClick={() => onSelect(option)}
          >
            <Icon name={option} />
            <strong id={`name-${option}`}>{COPY.roles[option]}</strong>
            {role === option && (
              <span className="selected-mark">
                <Icon name="check" />
              </span>
            )}
          </button>
        ))}
      </div>
    </section>
  );
}

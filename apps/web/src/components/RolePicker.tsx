import { COPY, type Role } from '@campus-ai/shared';

const campusRoles = ['STUDENT', 'TEACHER', 'TA', 'SCHOOL_ADMIN'] as const satisfies readonly Role[];

export type CampusRole = (typeof campusRoles)[number];

type RolePickerProps = {
  role: CampusRole;
  disabled: boolean;
  onSelect: (role: CampusRole) => void;
};

export function RolePicker({ role, disabled, onSelect }: RolePickerProps) {
  return (
    <section className="role-picker" aria-label={COPY.login.chooseRole}>
      <div className="role-grid">
        {campusRoles.map((option) => (
          <button
            key={option}
            className="role-tile"
            type="button"
            disabled={disabled}
            aria-pressed={role === option}
            aria-controls="role-login"
            aria-label={COPY.roles[option]}
            onClick={() => onSelect(option)}
          >
            <strong id={`name-${option}`}>
              {option === 'TEACHER'
                ? COPY.screening.teacher
                : option === 'SCHOOL_ADMIN'
                  ? COPY.screening.admin
                  : COPY.roles[option]}
            </strong>
          </button>
        ))}
      </div>
    </section>
  );
}

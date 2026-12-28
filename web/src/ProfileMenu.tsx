import { useEffect, useRef, useState } from 'react';
import { api, type Me } from './api';
import { ThemeToggle } from './theme';

/** Your picture in the header; opens the theme switch and Sign out. */
export function ProfileMenu({ me }: { me: Me }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    addEventListener('pointerdown', onDown);
    addEventListener('keydown', onKey);
    return () => {
      removeEventListener('pointerdown', onDown);
      removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="profile" ref={box}>
      <button ref={button} className="profile-button" aria-expanded={open} aria-label={`${me.name}, your menu`} onClick={() => setOpen(!open)}>
        {me.avatarUrl ? <img src={me.avatarUrl} alt="" /> : <span className="initial">{me.name.slice(0, 1).toUpperCase()}</span>}
        <span className="profile-name">{me.name}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="profile-menu">
          <div className="profile-who">
            <strong>{me.name}</strong> {me.isMod && <span className="badge">MOD</span>}
          </div>
          <ThemeToggle />
          <button
            onClick={async () => {
              await api.logout();
              location.href = '/';
            }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

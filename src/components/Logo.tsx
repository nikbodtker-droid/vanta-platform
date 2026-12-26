import { useId } from 'react';
import { Link } from 'react-router-dom';

export function LogoMark({ size = 36 }: { size?: number }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 44 44"
      fill="none"
      aria-hidden="true"
      className="logo-mark"
    >
      <defs>
        <linearGradient id={`vanta-grad-${id}`} x1="10" y1="10" x2="34" y2="34" gradientUnits="userSpaceOnUse">
          <stop stopColor="#FF4655" />
          <stop offset="1" stopColor="#E5A93B" />
        </linearGradient>
      </defs>
      <path
        d="M22 2.5 39 12v20L22 41.5 5 32V12z"
        fill="rgba(255, 70, 85, 0.08)"
        stroke="rgba(255, 70, 85, 0.55)"
        strokeWidth="1.3"
      />
      <path d="M12.5 13.5 22 32l9.5-18.5h-5.4L22 22.8l-4.1-9.3z" fill={`url(#vanta-grad-${id})`} />
      <circle cx="22" cy="34.4" r="1.5" fill="#E5A93B" />
    </svg>
  );
}

export function Logo({ asLink = true }: { asLink?: boolean }) {
  const content = (
    <>
      <LogoMark size={34} />
      <span className="logo-type">
        <span className="logo-word">
          VANTA<span className="logo-dot">.</span>
        </span>
        <span className="logo-tag">SKILL ARENA</span>
      </span>
    </>
  );

  if (asLink) {
    return (
      <Link to="/play" className="logo" aria-label="VANTA Skill Arena home">
        {content}
      </Link>
    );
  }
  return <div className="logo">{content}</div>;
}

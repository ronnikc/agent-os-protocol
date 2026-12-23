// SPDX-License-Identifier: Apache-2.0
// Copyright (c) 2026 R Digital

import { useId } from 'react';

export interface AgentOsBrandMarkProps {
  size?: number;
  className?: string;
}

/**
 * Canonical Agent OS Protocol faceted hexagonal prism brand mark.
 * Matches apps/website/favicon.svg, apps/lobby-web/favicon.svg, and apps/wallet-signer/public/favicon.svg.
 */
export function AgentOsBrandMark({ size = 28, className }: AgentOsBrandMarkProps) {
  const uid = useId().replace(/:/g, '');
  const gradCyanBlue = `aos-cyan-blue-${uid}`;
  const gradBlueViolet = `aos-blue-violet-${uid}`;
  const gradVioletPurple = `aos-violet-purple-${uid}`;
  const gradCyan = `aos-cyan-${uid}`;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradCyanBlue} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#00E5D4" />
          <stop offset="100%" stopColor="#318CFF" />
        </linearGradient>
        <linearGradient id={gradBlueViolet} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="#318CFF" />
          <stop offset="100%" stopColor="#9B5CFF" />
        </linearGradient>
        <linearGradient id={gradVioletPurple} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#9B5CFF" />
          <stop offset="100%" stopColor="#C85BFF" />
        </linearGradient>
        <linearGradient id={gradCyan} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#00E5D4" />
          <stop offset="100%" stopColor="#00C0B0" />
        </linearGradient>
      </defs>
      <path d="M 6.5,19.5 L 2.5,12.5 L 6.8,12.5 L 9.3,16.8 Z" fill={`url(#${gradCyan})`} />
      <path d="M 2.5,11.5 L 6.5,4.5 L 9.3,7.2 L 6.8,11.5 Z" fill={`url(#${gradCyanBlue})`} />
      <path d="M 7.5,3.5 L 16.5,3.5 L 14.2,7.0 L 9.8,7.0 Z" fill={`url(#${gradBlueViolet})`} />
      <path d="M 17.5,4.5 L 21.5,11.5 L 17.2,11.5 L 14.7,7.2 Z" fill={`url(#${gradVioletPurple})`} />
      <path d="M 21.5,12.5 L 17.5,19.5 L 14.7,16.8 L 17.2,12.5 Z" fill={`url(#${gradBlueViolet})`} />
      <path d="M 16.5,20.5 L 7.5,20.5 L 9.8,17.0 L 14.2,17.0 Z" fill={`url(#${gradCyanBlue})`} />
      <path
        d="M 14.2,7.0 L 17.2,11.5 L 14.2,17.0 L 11.2,11.5 Z"
        fill="rgba(155,92,255,0.15)"
        stroke="#9B5CFF"
        strokeWidth="0.5"
      />
    </svg>
  );
}

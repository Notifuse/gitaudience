import { createLink } from '@tanstack/react-router';
import { Button, type ButtonProps } from 'antd';
import { forwardRef } from 'react';

type AllowedButtonColor = 'default' | 'primary' | 'danger';

/**
 * TanStack Router `createLink` filtre la prop `type` (réservée aux liens) :
 * on l'interdit donc ici au profit de `color` + `variant` (`solid` / `outlined` / `filled` / `text` / `link`).
 */
type AnchorButtonProps = Omit<ButtonProps, 'color' | 'type'> & {
  color?: AllowedButtonColor;
};

const AntdAnchorButton = forwardRef<HTMLAnchorElement, AnchorButtonProps>(({ className, ...props }, ref) => (
  <Button
    ref={ref}
    {...props}
    className={className ? `no-underline hover:no-underline ${className}` : 'no-underline hover:no-underline'}
  />
));
AntdAnchorButton.displayName = 'AntdAnchorButton';

/** Bouton antd qui navigue via TanStack Router en conservant un vrai élément `<a>`. */
export const LinkButton = createLink(AntdAnchorButton);

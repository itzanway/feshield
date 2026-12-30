import clsx from 'clsx';
import type { ButtonHTMLAttributes } from 'react';
import { useOrders } from '../../hooks/useOrders';
import styles from './Button.module.scss';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'danger';
}

export function Button({ variant = 'primary', className, ...rest }: ButtonProps) {
  return <button className={clsx(styles.button, styles[variant], className)} {...rest} />;
}

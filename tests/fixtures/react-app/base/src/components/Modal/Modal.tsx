import type { ReactNode } from 'react';
import { Button } from '../Button';
import styles from './Modal.module.scss';

export interface ModalProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
}

export function Modal({ title, children, onClose }: ModalProps) {
  return (
    <div className={styles.backdrop} role="dialog" aria-label={title}>
      <h2>{title}</h2>
      {children}
      <Button variant="secondary" onClick={onClose}>
        Close
      </Button>
    </div>
  );
}

import type { ComponentPropsWithoutRef } from 'react';
import { Icon } from './Icon';

export default function Select(props: ComponentPropsWithoutRef<'select'>) {
  return (
    <div className="select-control">
      <select {...props} />
      <Icon name="chevron" />
    </div>
  );
}

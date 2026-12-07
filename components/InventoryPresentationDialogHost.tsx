import React, { useSyncExternalStore } from 'react';
import type { Product } from '../types';

interface Selection {
  product: Product;
  deferFocus: boolean;
}

export function createInventoryPresentationPicker() {
  let selection: Selection | null = null;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => selection,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(product: Product | null, deferFocus = false) {
      if (!product && !selection) return;
      selection = product ? { product, deferFocus } : null;
      listeners.forEach(listener => listener());
    },
  };
}

interface Props {
  picker: ReturnType<typeof createInventoryPresentationPicker>;
  children: (selection: Selection) => React.ReactNode;
}

// Publish the picker independently of the POS tree so opening it cannot
// invalidate the ticket, catalogue or search layout in the same update.
export default function InventoryPresentationDialogHost({ picker, children }: Props) {
  const selection = useSyncExternalStore(picker.subscribe, picker.getSnapshot, picker.getSnapshot);
  return selection ? children(selection) : null;
}

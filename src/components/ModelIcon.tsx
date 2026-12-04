import React from 'react';
import { Cpu } from 'lucide-react';
import type { ModelOption } from '../types/workspace';
import { modelBrand } from '../lib/modelBrand';

export function ModelIcon({ model, size = 20 }: { model: Pick<ModelOption, 'modelName' | 'label' | 'providerId'>; size?: number }) {
  const brand = modelBrand(model);
  if (!brand) return <Cpu aria-hidden="true" width={size} height={size} className="shrink-0 text-[#8E8D89]" />;
  return <img aria-hidden="true" alt="" src={`/model-icons/${brand.icon}.svg`} width={size} height={size} draggable={false}
    className={`shrink-0 object-contain ${brand.color ? '' : 'dark:invert'}`} />;
}

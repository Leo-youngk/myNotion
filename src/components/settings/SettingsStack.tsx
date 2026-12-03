import React, { useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion, useDragControls, type PanInfo } from 'motion/react';
import { NOTION_SPRINGS } from '../../lib/motion';

const EDGE_ZONE_PX = 26;

interface StackLayerProps {
  depth: number;
  width: number;
  isRoot?: boolean;
  onSwipeBack?: () => void;
  children: React.ReactNode;
}

/**
 * One screen of the Settings navigation stack. Pushed screens slide in from the right, the screen
 * underneath parallaxes left, and a left-edge swipe pops the top screen (the overlay shell's own
 * edge swipe only handles the root screen).
 */
const StackLayer: React.FC<StackLayerProps> = ({ depth, width, isRoot, onSwipeBack, children }) => {
  const controls = useDragControls();
  const swipeEnabled = !isRoot && depth === 0 && Boolean(onSwipeBack);
  const inEdge = (clientX: number, target: EventTarget | null) => {
    const el = target instanceof Element ? target.closest('[data-settings-layer]') : null;
    const left = el?.getBoundingClientRect().left ?? 0;
    return clientX - left <= EDGE_ZONE_PX;
  };

  return (
    <motion.div
      data-settings-layer=""
      inert={depth > 0}
      initial={isRoot ? false : { x: width }}
      animate={{ x: depth === 0 ? 0 : -Math.round(width * 0.28) }}
      exit={{ x: width }}
      transition={NOTION_SPRINGS.iosPush}
      drag={swipeEnabled ? 'x' : false}
      dragListener={false}
      dragControls={controls}
      dragConstraints={{ left: 0, right: 0 }}
      dragElastic={{ left: 0, right: 1 }}
      dragMomentum={false}
      onDragEnd={(_event: PointerEvent | MouseEvent | TouchEvent, info: PanInfo) => {
        if (info.offset.x > width * 0.32 || info.velocity.x > 480) onSwipeBack?.();
      }}
      onPointerDown={(event) => {
        if (!swipeEnabled || event.pointerType === 'mouse' || !inEdge(event.clientX, event.target)) return;
        controls.start(event);
      }}
      onTouchStart={(event) => {
        // Keep the overlay shell from treating a subpage edge swipe as "close Settings".
        if (swipeEnabled && event.touches.length === 1 && inEdge(event.touches[0].clientX, event.target)) {
          event.stopPropagation();
        }
      }}
      style={{ touchAction: 'pan-y' }}
      className={`absolute inset-0 overflow-hidden will-change-transform ${
        isRoot ? '' : 'shadow-[-8px_0_24px_rgba(0,0,0,0.08)] dark:shadow-[-8px_0_24px_rgba(0,0,0,0.45)]'
      }`}
    >
      {children}
      <motion.div
        aria-hidden="true"
        initial={false}
        animate={{ opacity: depth > 0 ? 1 : 0 }}
        transition={{ duration: 0.25 }}
        className="pointer-events-none absolute inset-0 bg-black/[0.04] dark:bg-black/30"
      />
    </motion.div>
  );
};

export interface StackScreen {
  key: string;
  node: React.ReactNode;
}

export const SettingsStack: React.FC<{
  root: React.ReactNode;
  screens: StackScreen[];
  onPop: () => void;
}> = ({ root, screens, onPop }) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(() => (typeof window === 'undefined' ? 430 : window.innerWidth));

  useLayoutEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth || window.innerWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={containerRef} className="relative flex-1 min-h-0 overflow-hidden">
      <StackLayer isRoot depth={screens.length} width={width}>
        {root}
      </StackLayer>
      <AnimatePresence initial={false}>
        {screens.map((screen, index) => (
          <StackLayer key={screen.key} depth={screens.length - 1 - index} width={width} onSwipeBack={onPop}>
            {screen.node}
          </StackLayer>
        ))}
      </AnimatePresence>
    </div>
  );
};

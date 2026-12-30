import React, {useEffect, useState} from 'react';
import {subscriptionAge} from '../device-time';
import {Label} from '../primitives';

export function ProfileUpdateTime({value, size = 11}: {value?: string; size?: number}) {
  const [tick, setTick] = useState(0);
  const {label, refreshAt} = subscriptionAge(value);
  useEffect(() => {
    if (refreshAt === undefined) return;
    const delay = Math.min(86_400_000, Math.max(1, refreshAt - Date.now()));
    const timer = setTimeout(() => setTick(previous => previous + 1), delay);
    return () => clearTimeout(timer);
  }, [refreshAt, tick]);
  return <Label size={size} muted>{label}</Label>;
}

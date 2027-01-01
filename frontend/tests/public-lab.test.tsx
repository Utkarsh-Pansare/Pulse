import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PublicLab } from '../src/lab/PublicLab';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  history.replaceState(null, '', '/');
});

describe('standalone Pulse Lab', () => {
  it.each(['/', '/how-it-works'])('renders the complete simulation at %s without backend bootstrap', path => {
    const fetch = vi.fn();
    const events = vi.fn();
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('EventSource', events);
    history.replaceState(null, '', path);
    render(<PublicLab />);

    expect(location.pathname).toBe(path);
    expect(document.title).toBe('Pulse Lab · Interactive uptime monitoring demo');
    expect(screen.getByRole('heading', { name: 'Take an API offline.' })).toBeTruthy();
    expect(screen.getByText('Simulation', { exact: true })).toBeTruthy();
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: /^Inspect / })).toHaveLength(9);
    const scenarios = screen.getByRole('group', { name: 'Choose a scenario' });
    expect(within(scenarios).getAllByRole('button')).toHaveLength(6);
    fireEvent.click(within(scenarios).getByRole('button', { name: 'Email retry' }));
    expect(screen.getByRole('heading', { name: 'Interrupt an email alert.' })).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
  });

  it('replaces an obsolete login URL instead of adding a history entry', () => {
    history.replaceState(null, '', '/login?old=1');
    const length = history.length;
    render(<PublicLab />);
    expect(location.pathname + location.search).toBe('/how-it-works');
    expect(history.length).toBe(length);
    expect(screen.getByRole('heading', { name: 'Take an API offline.' })).toBeTruthy();
  });
});

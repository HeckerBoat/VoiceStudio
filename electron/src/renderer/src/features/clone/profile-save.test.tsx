import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  save: vi.fn(),
  profiles: [] as Array<{ name: string }>,
}));
vi.mock('@/hooks/use-profiles', () => ({
  useCreateCloneProfile: () => ({ mutateAsync: mock.save, isPending: false }),
  useProfiles: () => ({ data: mock.profiles }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@tanstack/react-router', () => ({
  Link: ({ children }: { children: ReactNode }) => <a href="#models">{children}</a>,
}));
vi.mock('./portrait-search', () => ({ PortraitSearch: () => null }));
vi.mock('./profile-image-editor', () => ({ ProfileImageEditor: () => null }));
vi.mock('@/components/waveform-player', () => ({ WaveformPlayer: () => null }));
import { OptionalDetails, SaveProfileForm, defaultProfileName, nextAvailableProfileName } from './reference-panel';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mock.profiles = [];
});

it('blocks direct submission while transcribing and permits saving afterward', async () => {
  const file = new File(['audio'], 'voice.wav', { type: 'audio/wav' });
  const done = vi.fn();
  mock.save.mockResolvedValue({ id: 'saved', name: 'Voice' });
  const { container, rerender } = render(
    <SaveProfileForm file={file} onDone={done} transcribing selectOnSave={false} />,
  );
  fireEvent.change(screen.getByLabelText('clone.profile_name'), { target: { value: 'Voice' } });
  await act(async () => {
    fireEvent.submit(container.querySelector('form')!);
  });
  expect(mock.save).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  rerender(<SaveProfileForm file={file} onDone={done} transcribing={false} selectOnSave={false} />);
  fireEvent.submit(container.querySelector('form')!);
  await waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(mock.save).toHaveBeenCalledWith(
    expect.objectContaining({ name: 'Voice', refAudio: file }),
  );
});

it('pre-fills the save-configuration name from the uploaded audio file name', () => {
  const file = new File(['audio'], 'my-voice.wav', { type: 'audio/wav' });
  render(<SaveProfileForm file={file} onDone={() => {}} selectOnSave={false} />);

  expect((screen.getByLabelText('clone.profile_name') as HTMLInputElement).value).toBe('my-voice');
  expect(defaultProfileName('clip.final.m4a')).toBe('clip.final');
  expect(defaultProfileName('recording.webm')).toBe('');
});

it('opens optional details and explains a failed automatic transcription', async () => {
  const retry = vi.fn();
  render(<OptionalDetails transcription={{ state: 'failed', retry }} />);

  expect(await screen.findByText('transcriptions.failed')).toHaveClass('text-destructive');
  fireEvent.click(screen.getByRole('button', { name: 'referenceAsr.retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('hands missing reference ASR to the app-operation repair flow without losing retry', () => {
  const retry = vi.fn();
  const listener = vi.fn();
  window.addEventListener('voicestudio:repair-agent-open', listener);
  render(<OptionalDetails transcription={{ state: 'unavailable', retry }} />);

  fireEvent.click(screen.getByRole('button', { name: 'repairAgent.fix' }));

  expect(listener).toHaveBeenCalledOnce();
  const event = listener.mock.calls[0]?.[0] as CustomEvent<{ report: string; autoFix: boolean }>;
  expect(event.detail.autoFix).toBe(true);
  expect(event.detail.report).toContain('ACTION_REQUEST: Restore local reference-audio');
  fireEvent.click(screen.getByRole('button', { name: 'referenceAsr.retry' }));
  expect(retry).toHaveBeenCalledOnce();
  window.removeEventListener('voicestudio:repair-agent-open', listener);
});

describe('nextAvailableProfileName', () => {
  it('returns the name unchanged when it is free', () => {
    expect(nextAvailableProfileName('Voice', ['Other'])).toBe('Voice');
  });

  it('appends _1 when the name collides', () => {
    expect(nextAvailableProfileName('Voice', ['Voice'])).toBe('Voice_1');
  });

  it('skips already-taken numbered suffixes', () => {
    expect(nextAvailableProfileName('Voice', ['Voice', 'Voice_1', 'Voice_2'])).toBe('Voice_3');
  });

  it('increments an existing suffix instead of nesting it', () => {
    expect(nextAvailableProfileName('Voice_1', ['Voice_1'])).toBe('Voice_2');
  });

  it('treats names as case-insensitive', () => {
    expect(nextAvailableProfileName('voice', ['Voice', 'Voice_1'])).toBe('voice_2');
  });
});

it('renames a colliding profile name and cancels the save', async () => {
  mock.profiles = [{ name: 'Voice' }];
  const file = new File(['audio'], 'voice.wav', { type: 'audio/wav' });
  const done = vi.fn();
  mock.save.mockResolvedValue({ id: 'saved', name: 'Voice_1' });
  const { container } = render(<SaveProfileForm file={file} onDone={done} selectOnSave={false} />);
  fireEvent.change(screen.getByLabelText('clone.profile_name'), { target: { value: 'Voice' } });

  await act(async () => {
    fireEvent.submit(container.querySelector('form')!);
  });

  // Save is cancelled: backend is not called and onDone is not invoked.
  expect(mock.save).not.toHaveBeenCalled();
  expect(done).not.toHaveBeenCalled();
  // The field is filled with the next free name so the user can review it.
  expect((screen.getByLabelText('clone.profile_name') as HTMLInputElement).value).toBe('Voice_1');
});

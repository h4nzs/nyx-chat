// Copyright (c) 2026 Dehan Amada. All rights reserved.
// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react'
import { FiPlus, FiTrash2, FiX } from 'react-icons/fi'
import { useTranslation } from 'react-i18next'
import Portal from './ui/Portal'
import {
  POLL_OPTION_MAX_LENGTH,
  POLL_OPTIONS_MAX_COUNT,
  POLL_OPTIONS_MIN_COUNT,
  POLL_QUESTION_MAX_LENGTH
} from '@lib/polls'

interface PollCreateModalProps {
  onClose: () => void
  onCreate: (content: string) => void
}

export default function PollCreateModal({ onClose, onCreate }: PollCreateModalProps) {
  const { t } = useTranslation('chat')
  const [question, setQuestion] = useState('')
  const [options, setOptions] = useState<string[]>(['', ''])
  const [allowMultiple, setAllowMultiple] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const updateOption = (index: number, value: string) => {
    setOptions((current) => current.map((option, i) => (i === index ? value : option)))
  }

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault()
    const trimmedQuestion = question.trim()
    if (trimmedQuestion.length === 0 || trimmedQuestion.length > POLL_QUESTION_MAX_LENGTH) {
      setError(t('poll.invalid_question', { max: POLL_QUESTION_MAX_LENGTH }))
      return
    }
    const cleanedOptions = options.map((option) => option.trim()).filter(Boolean)
    if (
      cleanedOptions.length < POLL_OPTIONS_MIN_COUNT ||
      cleanedOptions.length > POLL_OPTIONS_MAX_COUNT ||
      cleanedOptions.some((option) => option.length > POLL_OPTION_MAX_LENGTH)
    ) {
      setError(t('poll.invalid_options', { max: POLL_OPTION_MAX_LENGTH }))
      return
    }
    onCreate(
      JSON.stringify({
        type: 'poll',
        question: trimmedQuestion,
        options: cleanedOptions,
        allowMultiple
      })
    )
  }

  return (
    <Portal>
      <div
        className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) onClose()
        }}
      >
        <form
          onSubmit={handleSubmit}
          className="w-full max-w-md rounded-2xl bg-bg-surface border border-text-secondary/10 shadow-neumorphic-convex p-4 flex flex-col gap-3 max-h-[90vh] overflow-y-auto"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-base font-bold text-text-primary">{t('poll.create_title')}</h2>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('poll.cancel')}
              className="p-2 rounded-full text-text-secondary hover:text-text-primary hover:bg-black/5 dark:hover:bg-white/5"
            >
              <FiX size={18} />
            </button>
          </div>

          <label className="flex flex-col gap-1 text-xs font-bold uppercase tracking-wider text-text-secondary">
            {t('poll.question_label')}
            <textarea
              autoFocus
              rows={2}
              value={question}
              maxLength={POLL_QUESTION_MAX_LENGTH}
              onChange={(event) => {
                setQuestion(event.target.value)
                setError(null)
              }}
              placeholder={t('poll.question_placeholder')}
              className="w-full resize-none rounded-xl bg-bg-main border border-text-secondary/10 px-3 py-2 text-sm font-medium text-text-primary placeholder:text-text-secondary outline-none focus:border-accent/50"
            />
          </label>

          <div className="flex flex-col gap-2">
            {options.map((option, index) => (
              <div key={index} className="flex items-center gap-2">
                <input
                  type="text"
                  value={option}
                  maxLength={POLL_OPTION_MAX_LENGTH}
                  onChange={(event) => {
                    updateOption(index, event.target.value)
                    setError(null)
                  }}
                  placeholder={t('poll.option_placeholder', { number: index + 1 })}
                  aria-label={t('poll.option_placeholder', { number: index + 1 })}
                  className="flex-1 rounded-xl bg-bg-main border border-text-secondary/10 px-3 py-2 text-sm text-text-primary placeholder:text-text-secondary outline-none focus:border-accent/50"
                />
                {options.length > POLL_OPTIONS_MIN_COUNT && (
                  <button
                    type="button"
                    onClick={() => setOptions((current) => current.filter((_, i) => i !== index))}
                    aria-label={t('poll.remove_option')}
                    className="p-2 rounded-full text-text-secondary hover:text-red-500 hover:bg-red-500/10"
                  >
                    <FiTrash2 size={16} />
                  </button>
                )}
              </div>
            ))}
            {options.length < POLL_OPTIONS_MAX_COUNT && (
              <button
                type="button"
                onClick={() => setOptions((current) => [...current, ''])}
                className="self-start flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-accent hover:opacity-80"
              >
                <FiPlus size={14} /> {t('poll.add_option')}
              </button>
            )}
          </div>

          <label className="flex items-center gap-2 text-sm text-text-primary cursor-pointer">
            <input
              type="checkbox"
              checked={allowMultiple}
              onChange={(event) => setAllowMultiple(event.target.checked)}
              className="accent-accent"
            />
            {t('poll.allow_multiple')}
          </label>

          {error && <p className="text-xs text-red-500">{error}</p>}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl text-sm font-bold text-text-secondary hover:bg-black/5 dark:hover:bg-white/5"
            >
              {t('poll.cancel')}
            </button>
            <button
              type="submit"
              className="px-4 py-2 rounded-xl text-sm font-bold bg-accent text-white shadow-neu-flat hover:-translate-y-0.5 active:translate-y-0 transition-all"
            >
              {t('poll.send')}
            </button>
          </div>
        </form>
      </div>
    </Portal>
  )
}

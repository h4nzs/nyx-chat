import { useId, useState } from 'react'
import { FiEye, FiEyeOff } from 'react-icons/fi'
import Alert from './Alert'
import { Spinner } from './Spinner';
import { apiErrorTranslator, formatApiError } from '@lib/apiErrorText';
import { useTranslation } from 'react-i18next';

interface AuthFormProps {
  onSubmit: (v: { a: string; b?: string; d?: string; name?: string }) => Promise<void>;
  button: string;
  isRegister?: boolean;
  disabled?: boolean;
}

export default function AuthForm({ onSubmit, button, isRegister = false, disabled = false }: AuthFormProps) {
  const { t } = useTranslation(['auth', 'common']);
  const [emailOrUsername, setA] = useState('')
  const [password, setB] = useState('')
  const [username, setD] = useState('')
  const [name, setE] = useState('')
  const [err, setErr] = useState<string>('')
  const [isLoading, setIsLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const formId = useId()
  const [isFocused, setIsFocused] = useState({
    emailOrUsername: false,
    password: false,
    username: false,
    name: false
  })

  // Determine button text from props or translation
  const getButtonText = () => {
      if (button === 'Login') return t('auth:buttons.login');
      if (button === 'Register') return t('auth:buttons.register');
      return button; // Akan merender 'Checking Security...' jika dikirim dari luar
  };
  
  const buttonText = getButtonText();
  const loadingText = t('common:actions.loading');

  // ✅ FIX 2: Gabungkan status loading internal dengan disabled eksternal (Turnstile)
  const isButtonDisabled = isLoading || disabled;

  return (
    <form
      className="space-y-4"
      onSubmit={async (e) => {
        e.preventDefault()
        if (isButtonDisabled) return; // Mencegah submit paksa jika masih disabled
        
        setErr('')
        setIsLoading(true)
        try {
          await onSubmit({ a: emailOrUsername, b: password, d: username, name })
        }
        catch (ex: unknown) {
          setErr(formatApiError(ex, apiErrorTranslator(t)));
        } finally {
          setIsLoading(false)
        }
      }}
    >
      {err ? <Alert message={err} /> : null}

      {isRegister ? (
        <>
          <div className="relative">
            <label htmlFor={`${formId}-name`} className="sr-only">{t('auth:fields.display_name')}</label>
            <input
              id={`${formId}-name`}
              name="name"
              type="text"
              autoComplete="name"
              enterKeyHint="next"
              required
              className={`w-full px-4 py-3 bg-bg-main text-text-primary rounded-lg focus:outline-none focus:ring-2 focus:ring-accent transition-all duration-300 ${
                isFocused.name 
                  ? 'shadow-neu-pressed dark:shadow-neu-pressed-dark' 
                  : 'shadow-neu-flat dark:shadow-neu-flat-dark'
              }`}
              placeholder={t('auth:fields.display_name')}
              value={name}
              onChange={(e) => setE(e.target.value)}
              disabled={isLoading}
              onFocus={() => setIsFocused({...isFocused, name: true})}
              onBlur={() => setIsFocused({...isFocused, name: false})}
            />
            <div className="absolute right-3 top-1/2 transform -translate-y-1/2 w-2 h-2 rounded-full bg-transparent transition-colors duration-300"></div>
          </div>

          <div className="relative">
            <label htmlFor={`${formId}-username`} className="sr-only">{t('auth:fields.username_id')}</label>
            <input
              id={`${formId}-username`}
              name="username"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              required
              className={`w-full px-4 py-3 bg-bg-main text-text-primary rounded-lg focus:outline-none focus:ring-2 focus:ring-accent transition-all duration-300 ${
                isFocused.username 
                  ? 'shadow-neu-pressed dark:shadow-neu-pressed-dark' 
                  : 'shadow-neu-flat dark:shadow-neu-flat-dark'
              }`}
              placeholder={t('auth:fields.username_id')}
              value={username}
              onChange={(e) => setD(e.target.value)}
              disabled={isLoading}
              onFocus={() => setIsFocused({...isFocused, username: true})}
              onBlur={() => setIsFocused({...isFocused, username: false})}
            />
            <div className="absolute right-3 top-1/2 transform -translate-y-1/2 w-2 h-2 rounded-full bg-transparent transition-colors duration-300"></div>
          </div>
        </>
      ) : (
        <div className="relative">
          <label htmlFor={`${formId}-username`} className="sr-only">{t('auth:fields.username')}</label>
          <input
            id={`${formId}-username`}
            name="username"
            type="text"
            autoComplete="username"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            required
            className={`w-full px-4 py-3 bg-bg-main text-text-primary rounded-lg focus:outline-none focus:ring-2 focus:ring-accent transition-all duration-300 ${
              isFocused.emailOrUsername 
                ? 'shadow-neu-pressed dark:shadow-neu-pressed-dark' 
                : 'shadow-neu-flat dark:shadow-neu-flat-dark'
            }`}
            placeholder={t('auth:fields.username')}
            value={emailOrUsername}
            onChange={(e) => setA(e.target.value)}
            disabled={isLoading}
            onFocus={() => setIsFocused({...isFocused, emailOrUsername: true})}
            onBlur={() => setIsFocused({...isFocused, emailOrUsername: false})}
          />
        </div>
      )}

      <div className="relative">
        <label htmlFor={`${formId}-password`} className="sr-only">{t('auth:fields.password')}</label>
        <input
          id={`${formId}-password`}
          name={isRegister ? 'new-password' : 'current-password'}
          autoComplete={isRegister ? 'new-password' : 'current-password'}
          enterKeyHint={isRegister ? 'done' : 'go'}
          minLength={8}
          required
          aria-describedby={isRegister ? `${formId}-password-constraints` : undefined}
          className={`w-full px-4 py-3 pr-12 bg-bg-main text-text-primary rounded-lg focus:outline-none focus:ring-2 focus:ring-accent transition-all duration-300 ${
            isFocused.password 
              ? 'shadow-neu-pressed dark:shadow-neu-pressed-dark' 
              : 'shadow-neu-flat dark:shadow-neu-flat-dark'
          }`}
          placeholder={t('auth:fields.password')}
          type={showPassword ? 'text' : 'password'}
          value={password}
          onChange={(e) => setB(e.target.value)}
          disabled={isLoading}
          onFocus={() => setIsFocused({...isFocused, password: true})}
          onBlur={() => setIsFocused({...isFocused, password: false})}
        />
        {isRegister && (
          <p id={`${formId}-password-constraints`} className="sr-only">
            {t('auth:validation.password_length')}
          </p>
        )}
        <button
          type="button"
          onClick={() => setShowPassword((visible) => !visible)}
          aria-label={showPassword ? t('auth:fields.hide_password') : t('auth:fields.show_password')}
          aria-pressed={showPassword}
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg p-2 text-text-secondary transition-colors hover:text-text-primary focus-visible:ring-2 focus-visible:ring-accent"
        >
          {showPassword ? <FiEyeOff size={18} /> : <FiEye size={18} />}
        </button>
      </div>

      <button
        type="submit"
        className={`w-full py-3 rounded-lg font-bold uppercase tracking-wider text-slate-950 dark:text-white transition-all duration-300 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-bg-surface focus:ring-accent bg-accent shadow-neu-flat dark:shadow-neu-flat-dark hover:-translate-y-0.5 hover:brightness-110 active:translate-y-0 active:shadow-neu-pressed dark:active:shadow-neu-pressed-dark ${
          isButtonDisabled ? 'opacity-50 cursor-not-allowed' : ''
        }`}
        aria-label={buttonText}
        disabled={isButtonDisabled}
      >
        {isLoading ? (
          <div className="flex items-center justify-center">
            <Spinner size="sm" className="mr-2" />
            {loadingText}
          </div>
        ) : buttonText}
      </button>
    </form>
  )
}

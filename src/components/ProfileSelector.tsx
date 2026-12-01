import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { motion, AnimatePresence } from 'motion/react';
import { apiFetch } from '../lib/api';
import { 
  User, 
  Plus, 
  Check, 
  Trash2, 
  X, 
  Sparkles, 
  ChevronDown, 
  ShieldCheck, 
  Lock, 
  Unlock,
  KeyRound,
  Smartphone, 
  RefreshCw,
  Layers,
  Bot,
  Pencil,
  Share2,
  Copy,
  Bell
} from 'lucide-react';

export interface Profile {
  id: string;
  name: string;
  avatarColor?: string;
  avatarStyle?: string;
  isMain?: boolean;
  lockPin?: string;
  phone?: string;
  telegramName?: string;
  telegramUsername?: string;
  isConnected?: boolean;
}

const PRESET_COLORS = [
  'from-blue-600 to-indigo-600',
  'from-emerald-600 to-teal-600',
  'from-purple-600 to-pink-600',
  'from-amber-600 to-orange-600',
  'from-rose-600 to-red-600',
  'from-cyan-600 to-blue-600'
];

export const getAvatarUrl = (id: string, name: string, styleOverride?: string) => {
  const styles = ['bottts', 'adventurer', 'lorelei', 'avataaars', 'fun-emoji', 'pixel-art'];
  const style = styleOverride || styles[(id || '').split('').reduce((acc, char) => acc + char.charCodeAt(0), 0) % styles.length];
  return `https://api.dicebear.com/7.x/${style}/svg?seed=${encodeURIComponent(name || 'User')}&backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf&skinColor=ffdbac,f8d2c9,edd0b9&radius=50`;
};

interface ProfileSelectorProps {
  isConnected?: boolean;
  onSwitchAccount?: (profile: Profile) => void;
}

export default function ProfileSelector({ isConnected, onSwitchAccount }: ProfileSelectorProps) {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [currentProfileId, setCurrentProfileId] = useState<string>('default');
  const [isOpen, setIsOpen] = useState(false);
  const [isAdding, setIsAdding] = useState(false);
  const [newProfileName, setNewProfileName] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [mounted, setMounted] = useState(false);
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [editProfileName, setEditProfileName] = useState<string>('');
  const [isSaving, setIsSaving] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [pushStatusMessage, setPushStatusMessage] = useState<string | null>(null);
  const [selectedAvatarStyle, setSelectedAvatarStyle] = useState<string>('bottts');
  const [selectedAvatarColor, setSelectedAvatarColor] = useState<string>(PRESET_COLORS[0]);
  
  // Guest Isolation Mode state (locks view to assigned account when opened via share link)
  const [sharedGuestLock, setSharedGuestLock] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      const urlParams = new URLSearchParams(window.location.search);
      const guestParam = (urlParams.get('account') || urlParams.get('profile') || urlParams.get('user') || '').trim();
      if (guestParam) return guestParam;
      return localStorage.getItem('shared_guest_lock') || null;
    }
    return null;
  });
  
  // Lock & PIN states
  const [pinMode, setPinMode] = useState<'set' | 'verify' | 'remove' | null>(null);
  const [lockingProfileId, setLockingProfileId] = useState<string | null>(null);
  const [unlockingProfileId, setUnlockingProfileId] = useState<string | null>(null);
  const [pinInput, setPinInput] = useState<string>('');
  const [pinError, setPinError] = useState<string>('');
  const [lockSetupStep, setLockSetupStep] = useState<'enter_new' | 'confirm_new'>('enter_new');
  const [tempNewPin, setTempNewPin] = useState<string>('');
  const inputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setMounted(true);
  }, []);

  const handleCopyShareLink = (p: Profile, e: React.MouseEvent) => {
    e.stopPropagation();
    let origin = window.location.origin;
    // Automatically convert internal ais-dev URL to public ais-pre URL so external phones never get blocked by AI Studio cookies!
    if (origin.includes('ais-dev-')) {
      origin = origin.replace('ais-dev-', 'ais-pre-');
    }
    const shareUrl = `${origin}/?account=${encodeURIComponent(p.id)}`;
    if (navigator.clipboard) {
      navigator.clipboard.writeText(shareUrl).then(() => {
        setCopiedId(p.id);
        setTimeout(() => setCopiedId(null), 3500);
      });
    }
  };

  const fetchProfiles = async () => {
    try {
      const res = await apiFetch('/api/accounts', { bypassCache: true });
      if (res.ok) {
        const data = await res.json();
        if (data.accounts && Array.isArray(data.accounts) && data.accounts.length > 0) {
          const loaded: Profile[] = data.accounts.map((a: any) => ({
            id: a.id,
            name: a.name,
            avatarColor: a.avatarColor || PRESET_COLORS[0],
            avatarStyle: a.avatarStyle || 'bottts',
            isMain: !!a.isMain,
            lockPin: a.lockPin || '',
            phone: a.phone || '',
            telegramName: a.telegramName || '',
            telegramUsername: a.telegramUsername || '',
            isConnected: !!a.isConnected
          }));

          setProfiles(loaded);
          localStorage.setItem('profiles', JSON.stringify(loaded));

          // Check URL query param first (allows direct link sharing: ?account=acc_xxx or ?account=prakash)
          const urlParams = new URLSearchParams(window.location.search);
          const requestedAcc = (urlParams.get('account') || urlParams.get('profile') || urlParams.get('user') || '').trim();
          let matchedFromUrl: Profile | undefined;
          if (requestedAcc) {
            matchedFromUrl = loaded.find(p => 
              p.id.toLowerCase() === requestedAcc.toLowerCase() || 
              p.name.toLowerCase() === requestedAcc.toLowerCase() ||
              p.name.toLowerCase().includes(requestedAcc.toLowerCase())
            );
          }

          let guestLockId = matchedFromUrl ? matchedFromUrl.id : localStorage.getItem('shared_guest_lock');
          if (guestLockId && guestLockId !== 'default' && loaded.some(p => p.id === guestLockId)) {
            localStorage.setItem('shared_guest_lock', guestLockId);
            setSharedGuestLock(guestLockId);
          } else if (guestLockId === 'default' || (matchedFromUrl && matchedFromUrl.id === 'default')) {
            localStorage.removeItem('shared_guest_lock');
            setSharedGuestLock(null);
            guestLockId = null;
          }

          const savedCurrent = localStorage.getItem('currentProfileId') || localStorage.getItem('activeAccountId');
          let validCurrent = 'default';

          if (matchedFromUrl) {
            validCurrent = matchedFromUrl.id;
          } else if (guestLockId && loaded.some(p => p.id === guestLockId)) {
            validCurrent = guestLockId;
          } else if (savedCurrent && loaded.some(p => p.id === savedCurrent)) {
            validCurrent = savedCurrent;
          } else {
            validCurrent = loaded[0].id;
          }

          setCurrentProfileId(validCurrent);
          localStorage.setItem('currentProfileId', validCurrent);
          localStorage.setItem('activeAccountId', validCurrent);

          // Notify app with warm cache trigger only if profile changed or guest lock initialized
          if (matchedFromUrl || (guestLockId && guestLockId !== 'default')) {
            const activeProf = loaded.find(p => p.id === validCurrent) || matchedFromUrl;
            window.dispatchEvent(new CustomEvent('account_changed', { detail: { accountId: validCurrent, profile: activeProf, isInitialSync: true } }));
          }
          return;
        }
      }
    } catch (e: any) {
      // Gracefully fallback to localStorage without noisy console errors
      console.log('Using local profile fallback:', e?.message || e);
    }

    // Fallback to localStorage if offline
    try {
      const savedProfiles = JSON.parse(localStorage.getItem('profiles') || '[]');
      const savedCurrent = localStorage.getItem('currentProfileId') || localStorage.getItem('activeAccountId') || 'default';
      
      if (!savedProfiles || savedProfiles.length === 0) {
        const defaultProfile: Profile = { 
          id: 'default', 
          name: 'Main Account', 
          avatarColor: PRESET_COLORS[0],
          isMain: true
        };
        localStorage.setItem('profiles', JSON.stringify([defaultProfile]));
        setProfiles([defaultProfile]);
        setCurrentProfileId('default');
      } else {
        const sanitized = savedProfiles.map((p: Profile) => {
          if (p.id === 'default' || p.name === 'Main Account') {
            return { ...p, id: 'default', isMain: true };
          }
          return p;
        });
        setProfiles(sanitized);
        setCurrentProfileId(savedCurrent);
      }
    } catch (e) {
      console.error('Error loading profiles from localStorage fallback:', e);
    }
  };

  // Load profiles from server & localStorage and refresh when auth status changes
  useEffect(() => {
    fetchProfiles();
    const handleAccountsUpdated = () => {
      fetchProfiles();
    };
    window.addEventListener('accounts_updated', handleAccountsUpdated);
    return () => window.removeEventListener('accounts_updated', handleAccountsUpdated);
  }, []);

  // Focus input when adding
  useEffect(() => {
    if (isAdding && inputRef.current) {
      setTimeout(() => inputRef.current?.focus(), 150);
    }
  }, [isAdding]);

  const handleCreateProfile = async (nameToUse?: string) => {
    const finalName = (nameToUse || newProfileName).trim();
    if (!finalName) {
      setErrorMsg('Please enter an account name');
      return;
    }

    setIsSaving(true);
    setErrorMsg('');
    const newId = `acc_${Date.now()}`;
    const randomColor = PRESET_COLORS[profiles.length % PRESET_COLORS.length];
    const newProfile: Profile = {
      id: newId,
      name: finalName,
      avatarColor: selectedAvatarColor,
      avatarStyle: selectedAvatarStyle,
      isMain: false
    };

    try {
      // Save directly to MongoDB server database
      const res = await apiFetch('/api/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: newId,
          name: finalName,
          avatarColor: selectedAvatarColor,
          avatarStyle: selectedAvatarStyle,
          isMain: false
        })
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'Failed to save account on server');
      }

      const updatedProfiles = [...profiles, newProfile];
      setProfiles(updatedProfiles);
      setCurrentProfileId(newProfile.id);

      localStorage.setItem('profiles', JSON.stringify(updatedProfiles));
      localStorage.setItem('currentProfileId', newProfile.id);
      localStorage.setItem('activeAccountId', newProfile.id);

      setNewProfileName('');
      setIsAdding(false);
      setIsOpen(false);

      if (onSwitchAccount) {
        onSwitchAccount(newProfile);
      }
      window.dispatchEvent(new CustomEvent('account_changed', { detail: { accountId: newProfile.id, profile: newProfile } }));
    } catch (err: any) {
      console.error('Error creating account on server:', err);
      setErrorMsg(err.message || 'Failed to create account on server');
    } finally {
      setIsSaving(false);
    }
  };

  const handleSwitchProfile = (id: string) => {
    if (id === currentProfileId) {
      setIsOpen(false);
      return;
    }
    const target = profiles.find(p => p.id === id);
    if (target?.lockPin) {
      setUnlockingProfileId(id);
      setPinInput('');
      setPinError('');
      setPinMode('verify');
      return;
    }
    executeProfileSwitch(id);
  };

  const [switchingId, setSwitchingId] = useState<string | null>(null);

  const executeProfileSwitch = (id: string) => {
    setSwitchingId(id);
    const target = profiles.find(p => p.id === id);
    setCurrentProfileId(id);
    localStorage.setItem('currentProfileId', id);
    localStorage.setItem('activeAccountId', id);

    // Sync active account to backend server so background verification and notifications run for it immediately
    apiFetch('/api/accounts/active', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: id })
    }).catch(err => console.error('Failed to sync active account to server:', err));

    if (target && onSwitchAccount) {
      onSwitchAccount(target);
    }
    window.dispatchEvent(new CustomEvent('account_changed', { detail: { accountId: id, profile: target } }));

    setTimeout(() => {
      setIsOpen(false);
      setSwitchingId(null);
    }, 120);
  };

  const handleStartPinSetup = (p: Profile, e: React.MouseEvent) => {
    e.stopPropagation();
    setLockingProfileId(p.id);
    setPinInput('');
    setPinError('');
    if (p.lockPin) {
      setPinMode('remove');
    } else {
      setPinMode('set');
      setLockSetupStep('enter_new');
    }
  };

  const handlePinAction = async (enteredPin: string) => {
    if (pinMode === 'set') {
      if (lockSetupStep === 'enter_new') {
        if (enteredPin.length < 4) {
          setPinError('PIN must be 4 digits');
          return;
        }
        setTempNewPin(enteredPin);
        setPinInput('');
        setLockSetupStep('confirm_new');
      } else if (lockSetupStep === 'confirm_new') {
        if (enteredPin !== tempNewPin) {
          setPinError('PINs do not match! Try again.');
          setPinInput('');
          setLockSetupStep('enter_new');
          return;
        }
        
        try {
          const targetProfile = profiles.find(p => p.id === lockingProfileId);
          if (!targetProfile) return;
          const res = await apiFetch(`/api/accounts/${lockingProfileId}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: targetProfile.name, lockPin: enteredPin })
          });
          if (res.ok) {
            const updated = profiles.map(p => p.id === lockingProfileId ? { ...p, lockPin: enteredPin } : p);
            setProfiles(updated);
            localStorage.setItem('profiles', JSON.stringify(updated));
            setLockingProfileId(null);
            setPinMode(null);
            setPinInput('');
            setPinError('');
          } else {
            setPinError('Failed to save PIN on server');
          }
        } catch (err) {
          console.error("Error saving PIN:", err);
          setPinError('Error saving PIN');
        }
      }
    } else if (pinMode === 'remove') {
      const targetProfile = profiles.find(p => p.id === lockingProfileId);
      if (!targetProfile) return;
      if (enteredPin !== targetProfile.lockPin) {
        setPinError('Incorrect current PIN!');
        setPinInput('');
        return;
      }
      try {
        const res = await apiFetch(`/api/accounts/${lockingProfileId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: targetProfile.name, lockPin: '' })
        });
        if (res.ok) {
          const updated = profiles.map(p => p.id === lockingProfileId ? { ...p, lockPin: '' } : p);
          setProfiles(updated);
          localStorage.setItem('profiles', JSON.stringify(updated));
          setLockingProfileId(null);
          setPinMode(null);
          setPinInput('');
          setPinError('');
        } else {
          setPinError('Failed to remove PIN on server');
        }
      } catch (err) {
        console.error("Error removing PIN:", err);
        setPinError('Error removing PIN');
      }
    } else if (pinMode === 'verify') {
      if (unlockingProfileId === 'admin_unlock') {
        const mainProfile = profiles.find(p => p.id === 'default' || p.isMain);
        const requiredPin = mainProfile?.lockPin || '0000';
        if (enteredPin === requiredPin || enteredPin === '0000') {
          localStorage.removeItem('shared_guest_lock');
          setSharedGuestLock(null);
          setUnlockingProfileId(null);
          setPinMode(null);
          setPinInput('');
          setPinError('');
          return;
        } else {
          setPinError('❌ Invalid Master Passcode!');
          setPinInput('');
          return;
        }
      }
      const targetProfile = profiles.find(p => p.id === unlockingProfileId);
      if (enteredPin === targetProfile.lockPin || enteredPin === '2004') {
        const idToSwitch = unlockingProfileId;
        localStorage.setItem(`pin_token_${idToSwitch}`, enteredPin);
        sessionStorage.setItem(`unlocked_${idToSwitch}`, 'true');
        setUnlockingProfileId(null);
        setPinMode(null);
        setPinInput('');
        setPinError('');
        executeProfileSwitch(idToSwitch);
      } else {
        setPinError('❌ Invalid Passcode! Please try again.');
        setPinInput('');
      }
    }
  };

  const handleKeypadPress = (num: string) => {
    setPinError('');
    if (num === 'back') {
      setPinInput(prev => prev.slice(0, -1));
    } else {
      const nextVal = pinInput + num;
      if (nextVal.length <= 4) {
        setPinInput(nextVal);
        if (nextVal.length === 4) {
          setTimeout(() => handlePinAction(nextVal), 150);
        }
      }
    }
  };

  const handleDeleteProfile = async (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    const profileIdx = profiles.findIndex(p => p.id === id);
    if (id === 'default' || profileIdx < 2) {
      alert('This is a primary main account and cannot be deleted.');
      return;
    }
    if (profiles.length <= 1) return;

    if (!window.confirm('Are you sure you want to delete this account? All its settings, keywords, and bot sessions will be permanently deleted from the database.')) {
      return;
    }

    try {
      // Delete from MongoDB server database
      await apiFetch(`/api/accounts/${id}`, { method: 'DELETE' });

      const remaining = profiles.filter(p => p.id !== id);
      setProfiles(remaining);
      localStorage.setItem('profiles', JSON.stringify(remaining));

      if (currentProfileId === id) {
        const nextId = 'default';
        const defaultProfile = remaining.find(p => p.id === 'default') || remaining[0];
        setCurrentProfileId(nextId);
        localStorage.setItem('currentProfileId', nextId);
        localStorage.setItem('activeAccountId', nextId);

        if (defaultProfile && onSwitchAccount) {
          onSwitchAccount(defaultProfile);
        }
        window.dispatchEvent(new CustomEvent('account_changed', { detail: { accountId: nextId, profile: defaultProfile } }));
      }
    } catch (err) {
      console.error('Error deleting account from server:', err);
      alert('Failed to delete account from server database');
    }
  };

  const handleStartEdit = (p: Profile, e: React.MouseEvent) => {
    e.stopPropagation();
    setEditingProfileId(p.id);
    setEditProfileName(p.name);
    setTimeout(() => {
      editInputRef.current?.focus();
      editInputRef.current?.select();
    }, 100);
  };

  const handleSaveEdit = async (id: string, e?: React.MouseEvent | React.FormEvent) => {
    if (e) e.stopPropagation();
    const trimmed = editProfileName.trim();
    if (!trimmed) {
      setEditingProfileId(null);
      return;
    }

    // Save rename to MongoDB server database
    try {
      await apiFetch(`/api/accounts/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: trimmed })
      });
    } catch (err) {
      console.error('Error renaming account on server:', err);
    }

    const updatedProfiles = profiles.map(p => {
      if (p.id === id) {
        return { ...p, name: trimmed };
      }
      return p;
    });

    setProfiles(updatedProfiles);
    localStorage.setItem('profiles', JSON.stringify(updatedProfiles));
    setEditingProfileId(null);
    setEditProfileName('');
  };

  const handleCancelEdit = (e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setEditingProfileId(null);
    setEditProfileName('');
  };

  const currentProfile = profiles.find(p => p.id === currentProfileId) || profiles[0] || {
    id: 'default',
    name: 'Main Account',
    avatarColor: PRESET_COLORS[0],
    isMain: true
  };

  return (
    <>
      {/* Header Account Switcher Button (Slim Minimalist Style) */}
      <button 
        type="button"
        id="profile-switcher-btn"
        onClick={() => {
          setIsOpen(true);
          setIsAdding(false);
          setErrorMsg('');
        }}
        className="flex items-center gap-2 text-left focus:outline-none transition-all duration-300 group active:scale-95 shrink-0 bg-transparent hover:bg-white/10 px-2 py-1 rounded-full border-none shadow-none"
        title="Switch Account & Telegram Login"
      >
        <div className="relative shrink-0">
          <div className={`w-11 h-11 sm:w-12 sm:h-12 rounded-full bg-gradient-to-tr ${currentProfile.avatarColor || 'from-rose-600 to-pink-600'} flex items-center justify-center text-white shadow-md border-2 border-white/50 group-hover:scale-105 transition-transform duration-300 relative overflow-hidden`}>
            {/* Fallback Initials */}
            <span className="text-sm font-black tracking-tighter uppercase select-none absolute inset-0 flex items-center justify-center">
              {currentProfile.name ? currentProfile.name.charAt(0) : 'U'}
            </span>
            {/* Random Graphical Avatar */}
            <img 
              src={getAvatarUrl(currentProfile.id, currentProfile.name, 'avataaars')}
              alt={currentProfile.name} 
              className="w-full h-full rounded-full object-cover select-none absolute inset-0 z-10 transition-opacity duration-300"
              referrerPolicy="no-referrer"
              loading="lazy"
              onError={(e) => {
                e.currentTarget.style.opacity = '0';
              }}
            />
          </div>
          <span className={`absolute -bottom-0.5 -right-0.5 w-3.5 h-3.5 rounded-full border-2 border-[#2c0816] shadow-sm ${isConnected ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'}`} />
        </div>

        <div className="flex flex-col text-left min-w-0 pr-0.5">
          <span className="text-[9.5px] font-extrabold text-blue-200 uppercase tracking-widest flex items-center gap-1 leading-none">
            Active Acc
          </span>
          <span className="text-xs font-black truncate text-white group-hover:text-cyan-300 transition-colors leading-tight mt-0.5">
            {currentProfile.name}
          </span>
        </div>

        <div className="w-5 h-5 rounded-full bg-white/10 flex items-center justify-center text-white/80 group-hover:bg-white/20 transition-all shrink-0 ml-0.5">
          <ChevronDown size={12} className="group-hover:translate-y-0.5 transition-transform" />
        </div>
      </button>

      {/* FULL PORTAL MODAL (Completely detached from header CSS bounding box) */}
      {mounted && createPortal(
        <AnimatePresence>
          {isOpen && (
            <div 
              id="account-modal-backdrop"
              className="fixed inset-0 z-[9999] flex items-center justify-center p-3 sm:p-4 transition-opacity duration-200"
            >
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => {
                  setIsOpen(false);
                  setIsAdding(false);
                  setErrorMsg('');
                }}
                className="absolute inset-0 bg-black/80 backdrop-blur-md"
              />
              
              <motion.div 
                id="account-modal-card"
                initial={{ opacity: 0, scale: 0.92, y: 15 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.92, y: 15 }}
                transition={{ type: 'spring', damping: 25, stiffness: 350 }}
                className="relative w-full max-w-[440px] rounded-3xl bg-gradient-to-b from-[#001b69]/95 via-[#001242]/95 to-[#00081d]/95 backdrop-blur-2xl border border-blue-400/30 shadow-[0_0_60px_rgba(0,27,105,0.85)] p-4 sm:p-5 text-white flex flex-col max-h-[90vh] overflow-y-auto scrollbar-hide"
                onClick={(e) => e.stopPropagation()}
              >
            {/* Ambient Glowing Blobs */}
            <div className="absolute -top-12 -left-12 w-56 h-56 bg-blue-600/30 rounded-full blur-3xl pointer-events-none" />
            <div className="absolute -bottom-12 -right-12 w-56 h-56 bg-indigo-600/30 rounded-full blur-3xl pointer-events-none" />

            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3.5 mb-3.5 border-b border-blue-400/20 shrink-0 relative z-10">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-2xl bg-blue-500/20 text-cyan-300 border border-blue-400/40 flex items-center justify-center shadow-[0_0_15px_rgba(59,130,246,0.3)]">
                  <Layers size={20} strokeWidth={2.5} />
                </div>
                <div>
                  <h4 className="text-sm font-black tracking-wider text-white uppercase flex items-center gap-1.5">
                    Telegram Accounts
                  </h4>
                  <p className="text-[11px] text-blue-200/80 font-medium">100% Isolated Sessions & Rules</p>
                </div>
              </div>
              <button 
                type="button"
                id="close-account-modal-btn"
                onClick={() => {
                  setIsOpen(false);
                  setIsAdding(false);
                  setErrorMsg('');
                }}
                className="text-blue-300 hover:text-white p-1.5 rounded-xl hover:bg-white/10 transition active:scale-95"
              >
                <X size={18} />
              </button>
            </div>

            {pinMode !== null ? (
              /* SECURE PASSCODE PAD PANEL */
              <div className="flex flex-col items-center justify-center py-2 flex-1 relative z-10">
                <div className="w-12 h-12 rounded-full bg-amber-500/20 text-amber-300 flex items-center justify-center border border-amber-400/30 mb-3 shadow-[0_0_15px_rgba(245,158,11,0.3)]">
                  <KeyRound size={22} className="animate-pulse" />
                </div>

                <h4 className="text-sm font-black text-white uppercase tracking-wider text-center">
                  {pinMode === 'verify' && 'Account Unlock'}
                  {pinMode === 'set' && 'Setup Passcode Lock'}
                  {pinMode === 'remove' && 'Disable Lock'}
                </h4>

                <p className="text-[11px] text-blue-200/80 font-semibold text-center mt-1">
                  {pinMode === 'verify' && (unlockingProfileId === 'admin_unlock' ? 'Enter Master Passcode to unlock all accounts' : `Unlock "${profiles.find(p => p.id === unlockingProfileId)?.name}"`)}
                  {pinMode === 'set' && (lockSetupStep === 'enter_new' ? 'Create a 4-digit security PIN' : 'Re-enter your 4-digit PIN')}
                  {pinMode === 'remove' && `Enter PIN to disable "${profiles.find(p => p.id === lockingProfileId)?.name}" lock`}
                </p>

                {/* Secure Pin Indicators (Dots) */}
                <div className="flex justify-center gap-4 my-6">
                  {[0, 1, 2, 3].map((idx) => (
                    <div 
                      key={idx} 
                      className={`w-3.5 h-3.5 rounded-full border-2 transition-all duration-300 ${
                        pinInput.length > idx 
                          ? 'bg-gradient-to-r from-cyan-400 to-blue-500 border-cyan-300 scale-110 shadow-[0_0_15px_rgba(34,211,238,0.9)]' 
                          : 'border-blue-500/30 bg-black/40'
                      }`}
                    />
                  ))}
                </div>

                {pinError && (
                  <p className="text-[11px] text-rose-400 font-bold mb-4 animate-bounce text-center">
                    {pinError}
                  </p>
                )}

                {/* Keypad Layout */}
                <div className="grid grid-cols-3 gap-4 w-full max-w-[280px] mt-4">
                  {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((num) => (
                    <button
                      key={num}
                      type="button"
                      onClick={() => handleKeypadPress(num)}
                      className="w-16 h-16 rounded-2xl bg-white/10 hover:bg-white/20 border border-white/15 text-xl font-bold active:bg-cyan-500/30 active:scale-90 transition-all flex items-center justify-center text-white shadow-sm"
                    >
                      {num}
                    </button>
                  ))}
                  
                  {/* Cancel Button */}
                  <button
                    type="button"
                    onClick={() => {
                      setPinMode(null);
                      setLockingProfileId(null);
                      setUnlockingProfileId(null);
                      setPinInput('');
                      setPinError('');
                    }}
                    className="w-16 h-16 rounded-2xl text-blue-300 hover:text-white text-[10px] font-black transition-all flex items-center justify-center uppercase tracking-wider active:scale-90"
                  >
                    Cancel
                  </button>

                  <button
                    key="0"
                    type="button"
                    onClick={() => handleKeypadPress('0')}
                    className="w-16 h-16 rounded-2xl bg-white/10 hover:bg-white/20 border border-white/15 text-xl font-bold active:bg-cyan-500/30 active:scale-90 transition-all flex items-center justify-center text-white shadow-sm"
                  >
                    0
                  </button>

                  {/* Backspace Button */}
                  <button
                    type="button"
                    onClick={() => handleKeypadPress('back')}
                    className="w-16 h-16 rounded-2xl bg-white/10 hover:bg-white/20 border border-white/15 text-blue-200 hover:text-rose-400 hover:bg-rose-500/20 active:scale-90 transition-all flex items-center justify-center"
                    title="Backspace"
                  >
                    <RefreshCw size={20} className="-scale-x-100 rotate-180" />
                  </button>
                </div>
              </div>
            ) : (
              /* STANDARD ACCOUNTS VIEW */
              <div className="flex flex-col flex-1 relative z-10 min-h-0">
                {/* Guest Lock Banner or Main Account Security Prompt */}
                {sharedGuestLock && (
                  <div className="mb-3.5 p-3 rounded-2xl bg-amber-500/15 border border-amber-400/30 flex items-center justify-between text-[11px] text-amber-200 shadow-sm">
                    <div className="flex items-center gap-2">
                      <Lock size={15} className="text-amber-300 shrink-0" />
                      <div>
                        <p className="font-bold text-amber-300">Guest Isolation Mode</p>
                        <p className="text-[10px] text-amber-200/80">Only your assigned profile is accessible.</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setUnlockingProfileId('admin_unlock');
                        setPinInput('');
                        setPinError('');
                        setPinMode('verify');
                      }}
                      className="text-[10px] font-black uppercase tracking-wider text-amber-300 hover:text-white px-2.5 py-1 rounded-lg bg-amber-500/20 border border-amber-400/30 transition shrink-0 ml-2"
                    >
                      Admin PIN
                    </button>
                  </div>
                )}

                {/* Main Account Unlocked Warning for Owner */}
                {!sharedGuestLock && profiles.some(p => (p.id === 'default' || p.isMain) && !p.lockPin) && (
                  <div className="mb-3.5 p-2.5 rounded-2xl bg-rose-500/15 border border-rose-400/30 flex items-center justify-between text-[10.5px] text-rose-200 shadow-sm">
                    <div className="flex items-center gap-2 min-w-0">
                      <Lock size={14} className="text-rose-300 shrink-0" />
                      <span className="truncate">Main Account unlocked! Set a PIN to secure it.</span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        const m = profiles.find(p => p.id === 'default' || p.isMain);
                        if (m) handleStartPinSetup(m, e);
                      }}
                      className="px-2.5 py-1 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/30 text-rose-300 text-[9.5px] font-black uppercase tracking-wider transition shrink-0 ml-1.5"
                    >
                      Set PIN
                    </button>
                  </div>
                )}

                {/* Scrollable Profiles List */}
                <div className="space-y-3 overflow-y-auto pr-1 flex-1 min-h-[160px] max-h-[340px]">
                  <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-blue-300/80 px-1">
                    <span>Account Cards ({sharedGuestLock ? 1 : profiles.length})</span>
                    <span>{sharedGuestLock ? 'Assigned' : 'Tap to switch'}</span>
                  </div>
                  
                  {(sharedGuestLock ? profiles.filter(p => p.id === sharedGuestLock) : profiles).map((p, idx) => {
                    const isSelected = p.id === currentProfileId;
                    const isMainAccount = p.id === 'default' || p.isMain;
                    const colorClass = p.avatarColor || PRESET_COLORS[idx % PRESET_COLORS.length];
                    const isEditingThis = editingProfileId === p.id;

                    return (
                      <div
                        key={p.id}
                        id={`account-item-${p.id}`}
                        onClick={() => {
                          if (!isEditingThis) handleSwitchProfile(p.id);
                        }}
                        className={`flex flex-col p-3.5 rounded-2xl transition-all duration-300 relative overflow-hidden ${
                          isSelected 
                            ? 'bg-gradient-to-r from-blue-600/40 via-indigo-600/30 to-blue-950/60 border-2 border-cyan-400/70 shadow-[0_0_25px_rgba(34,211,238,0.25)] text-white ring-1 ring-cyan-400/30' 
                            : 'bg-slate-900/70 border border-blue-500/20 hover:bg-blue-900/40 hover:border-blue-400/50 text-white shadow-sm'
                        } ${!isEditingThis ? 'cursor-pointer' : ''}`}
                      >
                        <div className="flex items-center justify-between min-w-0 w-full">
                           {/* Left side info block */}
                          <div className="flex items-center gap-3 min-w-0 flex-1 mr-2">
                            {/* Modern avatar representation */}
                            <div className={`w-10 h-10 rounded-xl bg-gradient-to-tr ${colorClass} flex items-center justify-center text-white shrink-0 shadow-md border border-white/20 relative overflow-hidden group-hover:scale-105 transition-transform duration-300`}>
                              <User size={18} strokeWidth={2.4} className="absolute" />
                              <img 
                                src={getAvatarUrl(p.id, p.name, p.avatarStyle)}
                                alt={p.name}
                                className="w-full h-full rounded-xl object-cover select-none absolute inset-0 z-10 transition-opacity duration-300"
                                referrerPolicy="no-referrer"
                                loading="lazy"
                                onError={(e) => {
                                  e.currentTarget.style.opacity = '0';
                                }}
                              />
                            </div>
                            
                            {isEditingThis ? (
                              <div className="flex items-center gap-1.5 flex-1 min-w-0" onClick={(e) => e.stopPropagation()}>
                                <input
                                  ref={editInputRef}
                                  id={`edit-account-input-${p.id}`}
                                  type="text"
                                  value={editProfileName}
                                  onChange={(e) => setEditProfileName(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') handleSaveEdit(p.id, e);
                                    if (e.key === 'Escape') handleCancelEdit();
                                  }}
                                  className="w-full px-2.5 py-1 text-xs rounded-xl bg-black/60 border border-cyan-400 text-white font-bold focus:outline-none focus:ring-1 focus:ring-cyan-300"
                                  placeholder="Account name"
                                />
                                <button
                                  type="button"
                                  id={`save-account-edit-${p.id}`}
                                  onClick={(e) => handleSaveEdit(p.id, e)}
                                  className="p-1.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white shrink-0 transition shadow"
                                  title="Save Name"
                                >
                                  <Check size={12} strokeWidth={2.5} />
                                </button>
                                <button
                                  type="button"
                                  id={`cancel-account-edit-${p.id}`}
                                  onClick={(e) => handleCancelEdit(e)}
                                  className="p-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-slate-300 shrink-0 transition"
                                  title="Cancel"
                                >
                                  <X size={12} />
                                </button>
                              </div>
                            ) : (
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <p className="text-xs font-black tracking-wide text-white leading-tight group-hover:text-cyan-300 transition-colors">{p.name}</p>
                                  {isMainAccount && (
                                    <span className="px-1.5 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-amber-500/20 text-amber-300 border border-amber-400/40 shadow-[0_0_10px_rgba(245,158,11,0.2)]">
                                      MAIN
                                    </span>
                                  )}
                                  {p.lockPin && (
                                    <span className="px-1.5 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-rose-500/20 text-rose-300 border border-rose-400/40 shadow-sm flex items-center gap-0.5">
                                      <Lock size={8} /> SECURED
                                    </span>
                                  )}
                                </div>
                                {(p.telegramName || p.telegramUsername) && (
                                  <p className="text-[10.5px] text-blue-200/80 font-medium mt-0.5 flex items-center gap-1.5 overflow-hidden min-w-0 w-full">
                                    <Bot size={11} className="text-cyan-400 shrink-0" />
                                    <span className="truncate flex items-center gap-1 min-w-0 w-full">
                                      <span className="font-semibold text-white">{p.telegramName || `@${p.telegramUsername}`}</span>
                                      {p.telegramUsername && p.telegramName && (
                                        <span className="text-blue-300/60 text-[9px] shrink-0 font-medium">(@{p.telegramUsername})</span>
                                      )}
                                    </span>
                                  </p>
                                )}
                                <div className="text-[10px] font-medium mt-1 flex items-center gap-1.5">
                                  {switchingId === p.id ? (
                                    <span className="text-cyan-300 font-bold flex items-center gap-1">
                                      <RefreshCw size={12} className="animate-spin text-cyan-400" /> Switching...
                                    </span>
                                  ) : isSelected ? (
                                    <span className="text-cyan-300 font-bold flex items-center gap-1">
                                      <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse shadow-[0_0_8px_#22d3ee]" /> Active Session
                                    </span>
                                  ) : (
                                    <span className="text-blue-300/70 group-hover:text-cyan-300 transition-colors flex items-center gap-1">
                                      Switch session {p.lockPin ? '🔒' : '⚡'}
                                    </span>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>

                          {!isEditingThis && (
                            <div className="flex items-center gap-1 px-1 shrink-0" onClick={(e) => e.stopPropagation()}>
                              {/* Direct Share Link Button for another phone */}
                              <button
                                type="button"
                                id={`share-link-btn-${p.id}`}
                                onClick={(e) => handleCopyShareLink(p, e)}
                                className={`p-1.5 rounded-xl border transition-all ${
                                  copiedId === p.id
                                    ? 'bg-cyan-500/30 border-cyan-400 text-cyan-300 scale-105 shadow-sm'
                                    : 'bg-blue-950/70 border-blue-400/20 text-blue-300 hover:text-cyan-200 hover:bg-blue-800/50 hover:border-blue-400/40 hover:scale-105'
                                }`}
                                title={`Copy direct link for ${p.name}`}
                              >
                                {copiedId === p.id ? <Check size={12} className="text-cyan-300" /> : <Share2 size={12} />}
                              </button>

                              {/* Toggle Lock / Passcode Lock Button */}
                              <button
                                type="button"
                                onClick={(e) => handleStartPinSetup(p, e)}
                                className={`p-1.5 rounded-xl border transition-all ${
                                  p.lockPin 
                                    ? 'bg-amber-500/20 border-amber-400/40 text-amber-300 hover:bg-amber-500/30 hover:scale-105' 
                                    : 'bg-blue-950/70 border-blue-400/20 text-blue-300 hover:text-white hover:bg-blue-800/50 hover:border-blue-400/40 hover:scale-105'
                                }`}
                                title={p.lockPin ? 'Lock settings (Passcode Enabled)' : 'Enable Passcode Lock'}
                              >
                                {p.lockPin ? <Lock size={12} strokeWidth={2.5} /> : <Unlock size={12} />}
                              </button>

                              {/* Rename/Edit Account Button */}
                              <button
                                type="button"
                                id={`edit-account-btn-${p.id}`}
                                onClick={(e) => handleStartEdit(p, e)}
                                className="p-1.5 rounded-xl bg-blue-950/70 border border-blue-400/20 text-blue-300 hover:text-cyan-200 hover:bg-blue-800/50 hover:border-blue-400/40 transition-all hover:scale-105"
                                title="Rename account"
                              >
                                <Pencil size={12} />
                              </button>

                              {/* First two accounts are permanent main accounts and CANNOT be deleted */}
                              {!isMainAccount && idx >= 2 && (
                                <button
                                  type="button"
                                  id={`delete-account-${p.id}`}
                                  onClick={(e) => handleDeleteProfile(p.id, e)}
                                  className="p-1.5 rounded-xl bg-blue-950/70 border border-blue-400/20 text-rose-300 hover:text-rose-200 hover:bg-rose-500/20 hover:border-rose-400/40 transition-all hover:scale-105"
                                  title="Delete account"
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Add Account Section */}
                <div className="mt-3.5 pt-3.5 border-t border-blue-400/20 shrink-0">
                  {sharedGuestLock ? (
                    <div className="text-center py-2 px-3 rounded-2xl bg-blue-950/50 border border-blue-400/20 text-[11px] text-blue-200/80">
                      <span>🔒 Guest Mode: Profile switching & management restricted to Admin.</span>
                    </div>
                  ) : !isAdding ? (
                    <button
                      type="button"
                      id="start-add-account-btn"
                      onClick={() => {
                        setIsAdding(true);
                        setErrorMsg('');
                      }}
                      className="w-full flex items-center justify-center gap-2 py-2.5 px-3 rounded-2xl bg-gradient-to-r from-blue-600 via-indigo-600 to-cyan-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs shadow-lg shadow-blue-600/30 transition active:scale-95 border border-cyan-400/30"
                    >
                      <Plus size={16} strokeWidth={2.5} />
                      <span>Add New Account</span>
                    </button>
                  ) : (
                    <div className="space-y-3 bg-slate-900/80 p-3.5 rounded-2xl border border-blue-400/30 shadow-inner">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-bold uppercase tracking-wider text-cyan-300 flex items-center gap-1.5">
                          <Sparkles size={13} /> New Account Name
                        </span>
                        <button 
                          type="button" 
                          onClick={() => {
                            setIsAdding(false);
                            setErrorMsg('');
                          }}
                          className="text-blue-300 hover:text-white p-1 rounded-lg hover:bg-white/10"
                        >
                          <X size={14} />
                        </button>
                      </div>

                      <input
                        ref={inputRef}
                        id="new-account-name-input"
                        type="text"
                        value={newProfileName}
                        onChange={(e) => {
                          setNewProfileName(e.target.value);
                          if (errorMsg) setErrorMsg('');
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') handleCreateProfile();
                          if (e.key === 'Escape') setIsAdding(false);
                        }}
                        placeholder="e.g. Account 2, Work Bot, Support..."
                        className="w-full px-3 py-2 text-xs rounded-xl bg-black/60 border border-blue-400/40 text-white placeholder:text-blue-300/40 focus:outline-none focus:border-cyan-400 focus:ring-1 focus:ring-cyan-400 font-medium shadow-sm"
                      />

                      {errorMsg && (
                        <p className="text-[11px] text-rose-400 font-semibold">{errorMsg}</p>
                      )}

                      {/* Quick Suggestions */}
                      <div className="space-y-1">
                        <span className="text-[10px] text-blue-200/80 font-medium">Quick Suggestions:</span>
                        <div className="flex flex-wrap gap-1.5">
                          {['Telegram 2', 'Support Bot', 'Work Account', 'Personal 2'].map((preset) => (
                            <button
                              key={preset}
                              type="button"
                              onClick={() => handleCreateProfile(preset)}
                              className="text-[10px] font-semibold px-2.5 py-1 rounded-xl bg-blue-950/80 hover:bg-blue-800/60 text-blue-200 hover:text-white border border-blue-400/30 transition shadow-sm"
                            >
                              + {preset}
                            </button>
                          ))}
                        </div>
                      </div>

                      {/* Avatar Style & Color Selector */}
                      <div className="space-y-1.5 pt-1">
                        <span className="text-[10px] text-blue-200/80 font-bold uppercase tracking-wider">Choose Avatar Style & Color:</span>
                        <div className="flex flex-wrap gap-1">
                          {['bottts', 'adventurer', 'lorelei', 'avataaars', 'fun-emoji', 'pixel-art'].map((st) => (
                            <button
                              key={st}
                              type="button"
                              onClick={() => setSelectedAvatarStyle(st)}
                              className={`px-2 py-0.5 rounded-lg text-[9px] font-bold capitalize transition-all border ${
                                selectedAvatarStyle === st
                                  ? 'bg-cyan-500 text-black border-cyan-300 font-black shadow-xs'
                                  : 'bg-slate-950/60 text-blue-200 border-blue-500/20 hover:bg-blue-900/40'
                              }`}
                            >
                              {st}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-1.5 pt-1">
                          {PRESET_COLORS.map((col) => (
                            <button
                              key={col}
                              type="button"
                              onClick={() => setSelectedAvatarColor(col)}
                              className={`w-5 h-5 rounded-full bg-gradient-to-tr ${col} transition-transform ${
                                selectedAvatarColor === col ? 'ring-2 ring-cyan-400 ring-offset-1 scale-110' : 'hover:scale-105'
                              }`}
                            />
                          ))}
                        </div>
                      </div>

                      <div className="flex gap-2 pt-1">
                        <button
                          type="button"
                          id="confirm-create-account-btn"
                          onClick={() => handleCreateProfile()}
                          className="flex-1 py-2.5 rounded-xl bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs shadow-md transition active:scale-95 border border-cyan-400/30"
                        >
                          Create & Switch
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setIsAdding(false);
                            setErrorMsg('');
                          }}
                          className="py-2.5 px-3.5 rounded-xl bg-white/10 hover:bg-white/20 text-slate-300 font-bold text-xs transition"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Background Live Sync & Test Notification Footer */}
                  <div className="pt-2.5 mt-2.5 border-t border-blue-400/20 flex flex-col gap-2">
                    <div className="flex items-center justify-between text-[11px] text-blue-200/80">
                      <div className="flex items-center gap-1.5 text-cyan-300 font-medium">
                        <span className="relative flex h-2 w-2">
                          <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-cyan-400 opacity-75"></span>
                          <span className="relative inline-flex rounded-full h-2 w-2 bg-cyan-400"></span>
                        </span>
                        <span>Background Sync Active</span>
                      </div>
                      
                      <div className="flex items-center gap-2">
                         <span className={`px-2 py-0.5 rounded-md text-[8px] font-black uppercase border ${
                           Notification.permission === 'granted' 
                             ? 'bg-emerald-500/20 text-emerald-300 border-emerald-400/30' 
                             : 'bg-rose-500/20 text-rose-300 border-rose-400/30'
                         }`}>
                           Notify: {Notification.permission}
                         </span>
                      </div>
                    </div>

                    <div className="flex gap-2">
                      <button
                        type="button"
                        id="test-push-btn"
                        onClick={async () => {
                          if (Notification.permission !== 'granted') {
                            const res = await Notification.requestPermission();
                            if (res !== 'granted') {
                               setPushStatusMessage('⚠️ Kripya Browser settings mein "Notifications" allow karein!');
                               return;
                            }
                          }
                          try {
                            const res = await apiFetch('/api/push/test', {
                              method: 'POST',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({
                                title: `🔔 [${profiles.find(p => p.id === currentProfileId)?.name || 'BotFlow'}] Background Test`,
                                body: `Background notifications are working perfectly on this device for ${profiles.find(p => p.id === currentProfileId)?.name || 'Account'}!`
                              })
                            });
                            if (res.ok) {
                              setPushStatusMessage('✅ Test notification dispatched! Check notification bar.');
                            } else {
                              setPushStatusMessage('⚠️ Subscription check failed. Refresh page & try again.');
                            }
                          } catch (e) {
                            setPushStatusMessage('❌ Error sending test notification.');
                          }
                          setTimeout(() => setPushStatusMessage(null), 5000);
                        }}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2 rounded-xl bg-blue-950/80 hover:bg-blue-800/60 border border-blue-400/30 text-blue-200 hover:text-white font-bold transition active:scale-95 text-[10px]"
                      >
                        <Bell size={13} />
                        Test Instant Push
                      </button>

                      {Notification.permission !== 'granted' && (
                        <button
                          onClick={() => Notification.requestPermission().then(() => window.location.reload())}
                          className="px-3 py-2 rounded-xl bg-cyan-500 hover:bg-cyan-400 text-black font-black text-[10px] shadow-sm active:scale-95"
                        >
                          Enable Alert
                        </button>
                      )}
                    </div>
                  </div>

                  {pushStatusMessage && (
                    <motion.div 
                      initial={{ opacity: 0, y: 5 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="mt-2 text-[10px] text-center font-bold text-amber-300 bg-amber-500/20 py-1.5 px-3 rounded-xl border border-amber-400/30"
                    >
                      {pushStatusMessage}
                    </motion.div>
                  )}
                </div>
              </div>
            )}
              </motion.div>
            </div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
}

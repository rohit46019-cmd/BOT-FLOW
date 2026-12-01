import React, { useState, useEffect, useRef, memo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import toast from 'react-hot-toast';
import { Plus, X, Hash, Link, Trash2, Sparkles, Zap, MessageSquare, Users, Check, Bell, ShieldCheck, ShieldAlert, UserX, ChevronDown, ChevronUp, Copy } from 'lucide-react';

export const KeywordInput = memo(({ value, onChange, onRemove, showRemove, darkMode, index }: any) => {
  const colors = ['emerald', 'blue', 'rose', 'amber', 'purple', 'indigo'];
  const color = colors[(index || 0) % 6];

  return (
    <div className="flex items-center gap-1.5 group">
      <div className={`flex-shrink-0 w-5 h-5 rounded flex items-center justify-center text-[9px] font-mono font-bold ${darkMode ? 'bg-white/10 text-slate-300' : 'bg-slate-200 text-slate-600'}`}>
        {(index || 0) + 1}
      </div>
      <div className="relative flex-1">
        <Hash size={12} className={`absolute left-2.5 top-1/2 -translate-y-1/2 text-${color}-500 pointer-events-none`} />
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder="Enter keyword or phrase..."
          className={`w-full pl-7 pr-3 py-1.5 border rounded-lg focus:ring-1 focus:ring-${color}-500 outline-none text-xs transition ${
            darkMode 
              ? `bg-${color}-500/10 border-${color}-500/30 text-white placeholder-white/20` 
              : `bg-${color}-50/50 border-${color}-200 text-slate-900 placeholder-slate-400`
          }`}
        />
      </div>
      {showRemove && (
        <button 
          onClick={onRemove} 
          className="p-1 text-rose-500 hover:bg-rose-500/10 rounded-md transition"
          title="Remove keyword"
        >
          <Trash2 size={13} />
        </button>
      )}
    </div>
  );
});

export const ReplyInput = memo(({ value, onChange, darkMode }: any) => {
  return (
    <div className="relative">
      <MessageSquare size={13} className="absolute left-2.5 top-2.5 text-blue-500 pointer-events-none" />
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Auto-reply text message..."
        rows={3}
        className={`w-full pl-7 pr-3 py-2 border rounded-lg focus:ring-1 focus:ring-blue-500 outline-none text-xs transition resize-none leading-relaxed ${
          darkMode 
            ? 'bg-white/5 border-white/10 text-white placeholder-white/20' 
            : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
        }`}
      />
    </div>
  );
});

interface AddKeywordSectionProps {
  editingKeyword: any;
  onSave: (data: any) => void;
  onCancel: () => void;
  darkMode: boolean;
}

const AddKeywordSection: React.FC<AddKeywordSectionProps> = ({ 
  editingKeyword, 
  onSave, 
  onCancel, 
  darkMode 
}) => {
  const [newKeywords, setNewKeywords] = useState<string[]>([""]);
  const [newReply, setNewReply] = useState("");
  const [newMatchMode, setNewMatchMode] = useState<'exact' | 'partial'>('exact');
  const [newMessageLinks, setNewMessageLinks] = useState<string[]>([""]);
  const [newMaxReplies, setNewMaxReplies] = useState<number | string>(0);
  const [newCooldownMinutes, setNewCooldownMinutes] = useState<number | string>(0);
  const [newAiReplyEnabled, setNewAiReplyEnabled] = useState(false);
  const [newApprovalMode, setNewApprovalMode] = useState(false);
  const [newNotifyOnHit, setNewNotifyOnHit] = useState(false);
  const [newTargetGroups, setNewTargetGroups] = useState<string[]>([]);
  const [newBlockedUsers, setNewBlockedUsers] = useState<string[]>([]);
  const [newBlockedUserKeywords, setNewBlockedUserKeywords] = useState<string[]>([]);
  const [blockedUserInput, setBlockedUserInput] = useState("");
  const [newNegativeKeywords, setNewNegativeKeywords] = useState<string[]>([]);
  const [negativeKeywordInput, setNegativeKeywordInput] = useState("");
  const [customGroupInput, setCustomGroupInput] = useState("");
  const [availableGroups, setAvailableGroups] = useState<{ id: string; title: string }[]>([]);
  const [showGroupDropdown, setShowGroupDropdown] = useState(false);
  const [groupSearchTerm, setGroupSearchTerm] = useState("");

  const fetchAvailableGroups = () => {
    fetch("/api/groups")
      .then(res => res.json())
      .then(data => {
        if (data && Array.isArray(data.groups)) {
          setAvailableGroups(data.groups);
        }
      })
      .catch(err => console.error("Error fetching groups:", err));
  };

  useEffect(() => {
    fetchAvailableGroups();

    const handleRefresh = () => {
      fetchAvailableGroups();
    };

    window.addEventListener('groups_updated', handleRefresh);
    window.addEventListener('account_changed', handleRefresh);

    return () => {
      window.removeEventListener('groups_updated', handleRefresh);
      window.removeEventListener('account_changed', handleRefresh);
    };
  }, []);

  const toggleSelectGroup = (groupIdOrTitle: string) => {
    if (newTargetGroups.includes(groupIdOrTitle)) {
      setNewTargetGroups(newTargetGroups.filter(g => g !== groupIdOrTitle));
    } else {
      setNewTargetGroups([...newTargetGroups, groupIdOrTitle]);
    }
  };

  const getGroupName = (idOrTitle: string) => {
    const found = availableGroups.find(g => g.id === idOrTitle || g.title === idOrTitle);
    if (found && found.title && found.title !== found.id) {
      return found.title;
    }
    return idOrTitle;
  };

  const prevEditingIdRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    const currentId = editingKeyword ? editingKeyword._id : null;
    if (prevEditingIdRef.current === currentId) {
      return; // Do not reset if ID has not changed (e.g., background polling refresh)
    }
    prevEditingIdRef.current = currentId;

    if (editingKeyword) {
      const kws = editingKeyword.keywords && editingKeyword.keywords.length > 0 
        ? [...editingKeyword.keywords] 
        : (editingKeyword.keyword ? [editingKeyword.keyword] : [""]);
      setNewKeywords(kws);
      setNewReply(editingKeyword.reply || "");
      const links = editingKeyword.message_links && editingKeyword.message_links.length > 0 
        ? [...editingKeyword.message_links] 
        : (editingKeyword.message_link ? [editingKeyword.message_link] : [""]);
      setNewMessageLinks(links);
      setNewMaxReplies(editingKeyword.max_replies !== undefined ? editingKeyword.max_replies : 0);
      setNewCooldownMinutes(editingKeyword.cooldown_minutes !== undefined ? editingKeyword.cooldown_minutes : 0);
      setNewMatchMode(editingKeyword.match_mode || 'exact');
      setNewAiReplyEnabled(!!editingKeyword.ai_reply_enabled);
      setNewApprovalMode(!!editingKeyword.approval_mode);
      setNewNotifyOnHit(!!editingKeyword.notify_on_hit);
      setNewTargetGroups(editingKeyword.target_groups || []);
      setNewBlockedUsers(Array.isArray(editingKeyword.blocked_users) ? editingKeyword.blocked_users : []);
      setNewBlockedUserKeywords(Array.isArray(editingKeyword.blocked_user_keywords) ? editingKeyword.blocked_user_keywords : []);
      setBlockedUserInput("");
      setNewNegativeKeywords(Array.isArray(editingKeyword.negative_keywords) ? editingKeyword.negative_keywords : []);
      setNegativeKeywordInput("");
    } else {
      setNewKeywords([""]);
      setNewReply("");
      setNewMessageLinks([""]);
      setNewMaxReplies(0);
      setNewCooldownMinutes(0);
      setNewMatchMode('exact');
      setNewAiReplyEnabled(false);
      setNewApprovalMode(false);
      setNewNotifyOnHit(false);
      setNewTargetGroups([]);
      setNewBlockedUsers([]);
      setNewBlockedUserKeywords([]);
      setBlockedUserInput("");
      setNewNegativeKeywords([]);
      setNegativeKeywordInput("");
    }
  }, [editingKeyword]);

  const addGroup = (group: string) => {
    const splitGroups = group.split(',').map(g => g.trim()).filter(g => g);
    let added = false;
    const nextGroups = [...newTargetGroups];
    const normalize = (id: string) => id.toString().trim().replace(/^-100|^ -100|^-/, "");

    for (const g of splitGroups) {
      const normG = normalize(g);
      const match = availableGroups.find(ag => ag.id === g || ag.title === g || normalize(ag.id) === normG || ag.id.replace(/^-100/, '') === normG);
      
      if (match) {
        if (!nextGroups.includes(match.id)) {
          nextGroups.push(match.id);
          added = true;
        }
      } else {
        // If it looks like a Telegram group ID (e.g. -100..., or numeric)
        const isTelegramId = /^-?\d+$/.test(g.replace(/\s+/g, ''));
        if (isTelegramId) {
          const formattedId = g.startsWith('-100') ? g : (g.startsWith('-') ? g : `-100${g}`);
          if (!nextGroups.includes(formattedId)) {
            nextGroups.push(formattedId);
            added = true;
          }
        } else {
          toast.error(`"${g}" Settings mein registered Target Group nahi hai! Sirf Settings wale groups allow hain.`);
        }
      }
    }
    if (added) {
      setNewTargetGroups(nextGroups);
      setCustomGroupInput("");
    }
  };

  const removeGroup = (group: string) => {
    setNewTargetGroups(newTargetGroups.filter(g => g !== group));
  };

  const addKeywordField = () => setNewKeywords([...newKeywords, ""]);
  const updateKeywordField = (index: number, value: string) => {
    const updated = [...newKeywords];
    updated[index] = value;
    setNewKeywords(updated);
  };
  const removeKeywordField = (index: number) => {
    if (newKeywords.length > 1) {
      setNewKeywords(newKeywords.filter((_, i) => i !== index));
    }
  };

  const addMessageLinkField = () => setNewMessageLinks([...newMessageLinks, ""]);
  const updateMessageLinkField = (index: number, value: string) => {
    const updated = [...newMessageLinks];
    updated[index] = value;
    setNewMessageLinks(updated);
  };
  const removeMessageLinkField = (index: number) => {
    if (newMessageLinks.length > 1) {
      setNewMessageLinks(newMessageLinks.filter((_, i) => i !== index));
    }
  };

  const addBlockedUser = (rawVal: string) => {
    const entries = rawVal.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    if (entries.length === 0) return;
    setNewBlockedUsers(prev => Array.from(new Set([...prev, ...entries])));
    setBlockedUserInput("");
  };

  const removeBlockedUser = (userEntry: string) => {
    setNewBlockedUsers(prev => prev.filter(u => u !== userEntry));
  };

  const toggleBlockedUserKeyword = (word: string) => {
    const trimmed = word.trim();
    if (!trimmed) return;
    setNewBlockedUserKeywords(prev =>
      prev.includes(trimmed) ? prev.filter(w => w !== trimmed) : [...prev, trimmed]
    );
  };

  const addNegativeKeyword = (rawVal: string) => {
    const entries = rawVal.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    if (entries.length === 0) return;
    setNewNegativeKeywords(prev => Array.from(new Set([...prev, ...entries])));
    setNegativeKeywordInput("");
  };

  const removeNegativeKeyword = (wordEntry: string) => {
    setNewNegativeKeywords(prev => prev.filter(w => w !== wordEntry));
  };

  const handleSave = () => {
    const pendingEntries = blockedUserInput
      .split(/[\n,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const finalBlockedUsers = Array.from(new Set([...newBlockedUsers, ...pendingEntries]));
    const pendingNegEntries = negativeKeywordInput
      .split(/[\n,]+/)
      .map(s => s.trim())
      .filter(Boolean);
    const finalNegativeKeywords = Array.from(new Set([...newNegativeKeywords, ...pendingNegEntries]));
    const activeWordsSet = new Set(newKeywords.map(k => k.trim().toLowerCase()).filter(Boolean));
    const finalBlockedUserKeywords = newBlockedUserKeywords
      .map(w => w.trim())
      .filter(w => w && activeWordsSet.has(w.toLowerCase()));
    onSave({
      keywords: newKeywords,
      reply: newReply,
      match_mode: newMatchMode,
      message_links: newMessageLinks,
      max_replies: Number(newMaxReplies) || 0,
      cooldown_minutes: Number(newCooldownMinutes) || 0,
      ai_reply_enabled: newAiReplyEnabled,
      approval_mode: newApprovalMode,
      notify_on_hit: newNotifyOnHit,
      target_groups: newTargetGroups,
      blocked_users: finalBlockedUsers,
      blocked_user_keywords: finalBlockedUserKeywords,
      negative_keywords: finalNegativeKeywords
    });
  };

  return (
    <div 
      className={`p-3 sm:p-5 transition duration-300 w-full h-full ${
        darkMode ? 'text-white' : 'text-slate-900'
      }`}
    >
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3.5 xl:gap-8">
        {/* Left Column: Keywords & Message */}
        <div className="space-y-4">
                {/* Keywords List */}
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className={`block text-[10px] font-black uppercase tracking-wider ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Keywords to Match
                    </label>
                    <div className="flex items-center gap-2">
                      {newKeywords.some(k => k.trim()) && (
                        <button
                          type="button"
                          onClick={() => {
                            const textToCopy = newKeywords.filter(k => k.trim()).join(', ');
                            navigator.clipboard.writeText(textToCopy);
                          }}
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold transition flex items-center gap-0.5 border ${
                            darkMode ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/30 hover:bg-indigo-500/30' : 'bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100'
                          }`}
                          title="Copy typed keywords to clipboard"
                        >
                          <Copy size={10} />
                          <span>Copy List</span>
                        </button>
                      )}
                      <span className={`text-[9px] font-mono ${darkMode ? 'text-slate-500' : 'text-slate-400'}`}>
                        {newKeywords.filter(k => k.trim()).length} keyword(s)
                      </span>
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    {newKeywords.map((kw, index) => (
                      <KeywordInput 
                        key={index}
                        index={index}
                        value={kw}
                        onChange={(val: string) => updateKeywordField(index, val)}
                        onRemove={() => removeKeywordField(index)}
                        showRemove={newKeywords.length > 1}
                        darkMode={darkMode}
                      />
                    ))}
                    <button 
                      type="button"
                      onClick={addKeywordField}
                      className={`w-full py-1.5 border border-dashed rounded-lg text-[10px] font-bold transition flex items-center justify-center gap-1 ${
                        darkMode 
                          ? 'border-white/10 text-slate-400 hover:border-blue-500/50 hover:text-blue-400 bg-white/[0.02]' 
                          : 'border-slate-200 text-slate-500 hover:border-blue-400 hover:text-blue-600 bg-slate-50/50'
                      }`}
                    >
                      <Plus size={12} />
                      <span>Add Another Keyword</span>
                    </button>
                  </div>
                </div>

                {/* Auto Reply Text */}
                <div>
                  <label className={`block text-[10px] font-black uppercase tracking-wider mb-1.5 ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                    Auto-Reply Message
                  </label>
                  <ReplyInput 
                    value={newReply}
                    onChange={setNewReply}
                    darkMode={darkMode}
                  />
                </div>

                {/* Match Mode, Max Replies & Cooldown */}
                <div className="flex flex-wrap sm:flex-nowrap items-end gap-2 xl:gap-4">
                  <div className="flex-1 min-w-[120px] space-y-1.5">
                    <label className={`block text-[10px] font-black uppercase tracking-wider whitespace-nowrap ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Match Mode
                    </label>
                    <div className={`p-0.5 rounded-lg flex h-9 items-stretch ${darkMode ? 'bg-white/5 border border-white/5' : 'bg-slate-100'}`}>
                      <button 
                        type="button"
                        onClick={() => setNewMatchMode('exact')}
                        className={`flex-1 px-1.5 rounded-md text-[10px] font-black uppercase tracking-tight transition ${
                          newMatchMode === 'exact' 
                            ? (darkMode ? 'bg-blue-600 text-white shadow-sm' : 'bg-white text-blue-600 shadow-sm') 
                            : (darkMode ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800')
                        }`}
                      >
                        Exact
                      </button>
                      <button 
                        type="button"
                        onClick={() => setNewMatchMode('partial')}
                        className={`flex-1 px-1.5 rounded-md text-[10px] font-black uppercase tracking-tight transition ${
                          newMatchMode === 'partial' 
                            ? (darkMode ? 'bg-blue-600 text-white shadow-sm' : 'bg-white text-blue-600 shadow-sm') 
                            : (darkMode ? 'text-slate-400 hover:text-slate-200' : 'text-slate-500 hover:text-slate-800')
                        }`}
                      >
                        Partial
                      </button>
                    </div>
                  </div>

                  <div className="flex-1 min-w-[90px] space-y-1.5">
                    <label className={`block text-[10px] font-black uppercase tracking-wider whitespace-nowrap ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Max Replies
                    </label>
                    <div className="relative">
                      <Hash size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                      <input
                        type="number"
                        value={newMaxReplies}
                        onChange={(e) => setNewMaxReplies(e.target.value)}
                        placeholder="0=Unlimited"
                        className={`w-full h-9 pl-7 pr-2 border rounded-lg focus:ring-1 focus:ring-blue-500 outline-none text-xs transition ${
                          darkMode ? 'bg-white/5 border-white/10 text-white' : 'bg-white border-slate-200 text-slate-900'
                        }`}
                      />
                    </div>
                  </div>

                  <div className="flex-1 min-w-[90px] space-y-1.5">
                    <label className={`block text-[10px] font-black uppercase tracking-wider whitespace-nowrap ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Cooldown (Min)
                    </label>
                    <div className="relative">
                      <Zap size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-amber-500 pointer-events-none" />
                      <input
                        type="number"
                        min="0"
                        value={newCooldownMinutes}
                        onChange={(e) => setNewCooldownMinutes(e.target.value === '' ? '' : Math.max(0, parseInt(e.target.value, 10) || 0))}
                        placeholder="0=Off"
                        className={`w-full h-9 pl-7 pr-2 border rounded-lg focus:ring-1 focus:ring-blue-500 outline-none text-xs transition ${
                          darkMode ? 'bg-white/5 border-white/10 text-white' : 'bg-white border-slate-200 text-slate-900'
                        }`}
                      />
                    </div>
                  </div>
                </div>
              </div>

              {/* Right Column: Links, Target Groups & Toggles */}
              <div className="space-y-3">
                {/* Message Links */}
                <div>
                  <label className={`block text-[10px] font-black uppercase tracking-wider mb-1.5 ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                    Telegram Message Link (Forward/Quote)
                  </label>
                  <div className="space-y-1.5">
                    {newMessageLinks.map((link, index) => (
                      <div key={index} className="flex items-center gap-1.5">
                        <div className="relative flex-1">
                          <Link size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-blue-400 pointer-events-none" />
                          <input
                            type="text"
                            value={link}
                            onChange={(e) => updateMessageLinkField(index, e.target.value)}
                            placeholder="https://t.me/c/12345/678"
                            className={`w-full pl-7 pr-2.5 py-1.5 border rounded-lg focus:ring-1 focus:ring-blue-500 outline-none text-xs transition ${
                              darkMode ? 'bg-white/5 border-white/10 text-white placeholder-white/20' : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
                            }`}
                          />
                        </div>
                        {newMessageLinks.length > 1 && (
                          <button 
                            type="button"
                            onClick={() => removeMessageLinkField(index)} 
                            className="p-1 text-rose-500 hover:bg-rose-500/10 rounded-md transition"
                          >
                            <Trash2 size={13} />
                          </button>
                        )}
                      </div>
                    ))}
                    <button 
                      type="button"
                      onClick={addMessageLinkField}
                      className={`w-full py-1 border border-dashed rounded-lg text-[10px] font-bold transition flex items-center justify-center gap-1 ${
                        darkMode 
                          ? 'border-white/10 text-slate-400 hover:border-blue-500/50 hover:text-blue-400 bg-white/[0.02]' 
                          : 'border-slate-200 text-slate-500 hover:border-blue-400 hover:text-blue-600 bg-slate-50/50'
                      }`}
                    >
                      <Plus size={11} />
                      <span>Add Another Link</span>
                    </button>
                  </div>
                </div>

                {/* Target Groups */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className={`block text-[10px] font-black uppercase tracking-wider ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                      Target Groups
                    </label>
                    <span className={`text-[9px] font-mono font-bold ${
                      newTargetGroups.length === 0 ? 'text-emerald-500' : 'text-indigo-500'
                    }`}>
                      {newTargetGroups.length === 0 ? "All Groups" : `${newTargetGroups.length} Selected`}
                    </span>
                  </div>

                  {/* Manual Add Input */}
                  <div className="flex gap-1.5">
                    <div className="relative flex-1">
                      <Users size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-indigo-400 pointer-events-none" />
                      <input
                        type="text"
                        value={customGroupInput}
                        onChange={(e) => setCustomGroupInput(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addGroup(customGroupInput); } }}
                        placeholder="Enter registered Group ID or Name..."
                        className={`w-full pl-7 pr-2.5 py-1.5 border rounded-lg focus:ring-1 focus:ring-indigo-500 outline-none text-xs transition ${
                          darkMode ? 'bg-white/5 border-white/10 text-white placeholder-white/20' : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
                        }`}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => addGroup(customGroupInput)}
                      className="px-2.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-[10px] rounded-lg transition flex items-center gap-1 flex-shrink-0"
                    >
                      <Plus size={11} /> Add
                    </button>
                  </div>

                  {/* Available Groups List for Easy 1-Click Multi-Selection */}
                  {availableGroups.length > 0 ? (
                    <div className="flex flex-wrap gap-1 max-h-28 overflow-y-auto p-1.5 rounded-lg border bg-black/5 dark:bg-white/5">
                      <button
                        type="button"
                        onClick={() => setNewTargetGroups([])}
                        className={`px-2 py-1 rounded-md text-[10px] font-bold transition flex items-center gap-1 border ${
                          newTargetGroups.length === 0
                            ? 'bg-emerald-600 text-white border-emerald-500 shadow-sm'
                            : (darkMode ? 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100')
                        }`}
                      >
                        <Users size={10} />
                        <span>All Groups</span>
                        {newTargetGroups.length === 0 && <Check size={11} className="text-emerald-300" />}
                      </button>
                      {availableGroups.map((g) => {
                        const isSelected = newTargetGroups.includes(g.id) || newTargetGroups.includes(g.title);
                        return (
                          <button
                            key={g.id}
                            type="button"
                            onClick={() => toggleSelectGroup(g.id)}
                            className={`px-2 py-1 rounded-md text-[10px] font-bold transition flex items-center gap-1 border ${
                              isSelected
                                ? 'bg-indigo-600 text-white border-indigo-500 shadow-sm'
                                : (darkMode ? 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100')
                            }`}
                          >
                            <Users size={10} />
                            <span className="truncate max-w-[140px]">{g.title !== g.id ? g.title : `Group ${g.id}`}</span>
                            {isSelected ? <Check size={11} className="text-emerald-300" /> : <Plus size={10} className="opacity-50" />}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className={`p-2.5 rounded-lg border text-xs ${
                      darkMode ? 'bg-amber-500/10 border-amber-500/20 text-amber-300' : 'bg-amber-50 border-amber-200 text-amber-800'
                    }`}>
                      <p className="font-bold text-[10.5px]">⚠️ Settings mein koi Target Group ID configure nahi hai</p>
                      <p className="text-[9.5px] opacity-80 mt-0.5">Bot strictly sirf Settings mein add kiye gaye groups mein reply karta hai. Kripya pehle <b>Settings &gt; Target Group IDs</b> mein group add karein.</p>
                    </div>
                  )}

                  {/* Selected Groups Pills */}
                  <div className="space-y-1">
                    <div className={`flex flex-wrap gap-1 p-1.5 rounded-lg border ${
                      newTargetGroups.length === 0 
                        ? 'bg-emerald-500/5 border-emerald-500/20' 
                        : 'bg-indigo-500/5 border-indigo-500/20'
                    }`}>
                      {newTargetGroups.length === 0 ? (
                        <span className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold shadow-sm ${
                          darkMode ? 'bg-emerald-600/30 text-emerald-200 border border-emerald-400/30' : 'bg-emerald-100 text-emerald-900 border border-emerald-300'
                        }`}>
                          <Users size={11} className="text-emerald-500" />
                          <span>All Target Groups</span>
                        </span>
                      ) : (
                        newTargetGroups.map((grp, idx) => {
                          const displayName = getGroupName(grp);
                          return (
                            <span
                              key={idx}
                              className={`inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold shadow-sm ${
                                darkMode ? 'bg-indigo-600/30 text-indigo-200 border border-indigo-400/30' : 'bg-indigo-100 text-indigo-900 border border-indigo-300'
                              }`}
                            >
                              <Users size={11} className="text-indigo-500" />
                              <span className="truncate max-w-[160px]" title={grp}>{displayName}</span>
                              <button
                                type="button"
                                onClick={() => removeGroup(grp)}
                                className="hover:text-rose-500 transition ml-1 p-0.5"
                                title="Remove group"
                              >
                                <X size={11} />
                              </button>
                            </span>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>

                {/* Specific Keyword Blocked Users / Bots (Approval Mode) */}
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between">
                    <label className={`flex items-center gap-1 text-[10px] font-black uppercase tracking-wider ${darkMode ? 'text-rose-300' : 'text-rose-700'}`}>
                      <ShieldAlert size={11} className="text-rose-500" />
                      <span>Blocked Users / Bots (Requires Approval)</span>
                    </label>
                    <span className={`text-[9px] font-mono font-bold ${newBlockedUsers.length > 0 ? 'text-rose-500' : 'text-slate-400'}`}>
                      {newBlockedUsers.length === 0 ? "None" : `${newBlockedUsers.length} Blocked`}
                    </span>
                  </div>
                  <div className="flex gap-1.5">
                    <div className="relative flex-1">
                      <UserX size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-rose-400 pointer-events-none" />
                      <input
                        type="text"
                        value={blockedUserInput}
                        onChange={(e) => setBlockedUserInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addBlockedUser(blockedUserInput);
                          }
                        }}
                        placeholder="e.g. @FB537bot or User ID"
                        className={`w-full pl-7 pr-2.5 py-1.5 border rounded-lg focus:ring-1 focus:ring-rose-500 outline-none text-xs font-mono transition ${
                          darkMode ? 'bg-white/5 border-white/10 text-white placeholder-white/20' : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
                        }`}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => addBlockedUser(blockedUserInput)}
                      className="px-2.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white font-bold text-[10px] rounded-lg transition flex items-center gap-1 flex-shrink-0"
                    >
                      <Plus size={11} /> Block
                    </button>
                  </div>
                  {newBlockedUsers.length > 0 && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap gap-1 p-1.5 rounded-lg border bg-rose-500/5 border-rose-500/20">
                        {newBlockedUsers.map((usr, idx) => (
                          <span
                            key={`${usr}-${idx}`}
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono font-bold ${
                              darkMode ? 'bg-rose-600/25 text-rose-200 border border-rose-500/30' : 'bg-rose-100 text-rose-900 border border-rose-300'
                            }`}
                          >
                            <span>🛑 {usr}</span>
                            <button
                              type="button"
                              onClick={() => removeBlockedUser(usr)}
                              className="hover:text-rose-400 transition ml-0.5"
                              title="Unblock"
                            >
                              <X size={10} />
                            </button>
                          </span>
                        ))}
                      </div>

                      {/* Specific Word Selector inside this Rule */}
                      {newKeywords.some(k => k.trim()) && (
                        <div className={`p-2 rounded-lg border space-y-1.5 ${
                          darkMode ? 'bg-amber-500/5 border-amber-500/20' : 'bg-amber-50/70 border-amber-200'
                        }`}>
                          <div className="flex items-center justify-between gap-2">
                            <span className={`text-[9.5px] font-black uppercase tracking-wider ${darkMode ? 'text-amber-300' : 'text-amber-800'}`}>
                              Apply Block On Specific Word:
                            </span>
                            <span className={`text-[9px] font-bold ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>
                              {newBlockedUserKeywords.length === 0 ? 'All words in this rule' : `${newBlockedUserKeywords.length} specific word(s)`}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1">
                            <button
                              type="button"
                              onClick={() => setNewBlockedUserKeywords([])}
                              className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition ${
                                newBlockedUserKeywords.length === 0
                                  ? 'bg-amber-500 text-slate-950 border-amber-400 shadow-xs'
                                  : (darkMode ? 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100')
                              }`}
                            >
                              All Words in Rule
                            </button>
                            {Array.from(new Set<string>(newKeywords.map((k: string) => k.trim()).filter(Boolean))).map((word: string, wIdx: number) => {
                              const isWordSelected = newBlockedUserKeywords.some(
                                w => w.trim().toLowerCase() === word.toLowerCase()
                              );
                              return (
                                <button
                                  key={`${word}-${wIdx}`}
                                  type="button"
                                  onClick={() => toggleBlockedUserKeyword(word)}
                                  className={`px-2 py-0.5 rounded-md text-[10px] font-bold border transition flex items-center gap-1 ${
                                    isWordSelected
                                      ? 'bg-rose-600 text-white border-rose-500 shadow-xs'
                                      : (darkMode ? 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10' : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100')
                                  }`}
                                >
                                  <Hash size={9} />
                                  <span>{word}</span>
                                  {isWordSelected && <Check size={9} />}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  <p className={`text-[8.5px] leading-tight ${darkMode ? 'text-slate-500' : 'text-slate-400'}`}>
                    Sirf is specific keyword/word ke liye block karein — jab ye user/bot message bhejega toh auto-reply ruk kar approval mangega (baaki keywords normal chalenge).
                  </p>
                </div>

                {/* Negative Keywords / Exclusion Words */}
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between">
                    <label className={`flex items-center gap-1 text-[10px] font-black uppercase tracking-wider ${darkMode ? 'text-amber-300' : 'text-amber-700'}`}>
                      <ShieldCheck size={11} className="text-amber-500" />
                      <span>Negative Keywords (Ignore If Present)</span>
                    </label>
                    <span className={`text-[9px] font-mono font-bold ${newNegativeKeywords.length > 0 ? 'text-amber-500' : 'text-slate-400'}`}>
                      {newNegativeKeywords.length === 0 ? "None" : `${newNegativeKeywords.length} Excluded`}
                    </span>
                  </div>
                  <div className="flex gap-1.5">
                    <div className="relative flex-1">
                      <Hash size={12} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-amber-400 pointer-events-none" />
                      <input
                        type="text"
                        value={negativeKeywordInput}
                        onChange={(e) => setNegativeKeywordInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addNegativeKeyword(negativeKeywordInput);
                          }
                        }}
                        placeholder="e.g. done, cancel, paid (comma separated)"
                        className={`w-full pl-7 pr-2.5 py-1.5 border rounded-lg focus:ring-1 focus:ring-amber-500 outline-none text-xs font-mono transition ${
                          darkMode ? 'bg-white/5 border-white/10 text-white placeholder-white/20' : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
                        }`}
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => addNegativeKeyword(negativeKeywordInput)}
                      className="px-2.5 py-1.5 bg-amber-600 hover:bg-amber-700 text-white font-bold text-[10px] rounded-lg transition flex items-center gap-1 flex-shrink-0"
                    >
                      <Plus size={11} /> Exclude
                    </button>
                  </div>
                  {newNegativeKeywords.length > 0 && (
                    <div className="flex flex-wrap gap-1 p-1.5 rounded-lg border bg-amber-500/5 border-amber-500/20">
                      {newNegativeKeywords.map((neg, idx) => (
                        <span
                          key={`${neg}-${idx}`}
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono font-bold ${
                            darkMode ? 'bg-amber-500/20 text-amber-200 border border-amber-500/30' : 'bg-amber-100 text-amber-900 border border-amber-300'
                          }`}
                        >
                          <span>🚫 {neg}</span>
                          <button
                            type="button"
                            onClick={() => removeNegativeKeyword(neg)}
                            className="hover:text-amber-400 transition ml-0.5"
                            title="Remove excluded word"
                          >
                            <X size={10} />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <p className={`text-[8.5px] leading-tight ${darkMode ? 'text-slate-500' : 'text-slate-400'}`}>
                    Agar message mein inme se koi bhi word hoga (jaise "done" ya "cancel"), toh ye rule reply nahi bhejega.
                  </p>
                </div>

                {/* 3 Compact Feature Toggles */}
                <div className="grid grid-cols-3 gap-1.5 pt-1">
                  {/* AI Smart Reply */}
                  <button
                    type="button"
                    onClick={() => setNewAiReplyEnabled(!newAiReplyEnabled)}
                    className={`p-2 rounded-lg border text-left transition ${
                      newAiReplyEnabled 
                        ? (darkMode ? 'bg-blue-500/20 border-blue-500/40 text-blue-300' : 'bg-blue-50 border-blue-200 text-blue-700') 
                        : (darkMode ? 'bg-white/5 border-white/10 text-slate-400 hover:border-white/20' : 'bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100')
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <Sparkles size={13} className={newAiReplyEnabled ? 'text-blue-500' : ''} />
                      <span className={`text-[9px] font-black uppercase px-1.5 py-0.2 rounded ${newAiReplyEnabled ? 'bg-blue-500 text-white' : (darkMode ? 'bg-white/10 text-slate-400' : 'bg-slate-200 text-slate-600')}`}>
                        {newAiReplyEnabled ? 'ON' : 'OFF'}
                      </span>
                    </div>
                    <p className="text-[10px] font-black tracking-tight leading-tight">AI Smart</p>
                    <p className={`text-[8px] leading-tight truncate ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>Gemini assist</p>
                  </button>

                  {/* Notify on Hit */}
                  <button
                    type="button"
                    onClick={() => setNewNotifyOnHit(!newNotifyOnHit)}
                    className={`p-2 rounded-lg border text-left transition ${
                      newNotifyOnHit 
                        ? (darkMode ? 'bg-emerald-500/20 border-emerald-500/40 text-emerald-300' : 'bg-emerald-50 border-emerald-200 text-emerald-700') 
                        : (darkMode ? 'bg-white/5 border-white/10 text-slate-400 hover:border-white/20' : 'bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100')
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <Bell size={13} className={newNotifyOnHit ? 'text-emerald-500 animate-pulse' : ''} />
                      <span className={`text-[9px] font-black uppercase px-1.5 py-0.2 rounded ${newNotifyOnHit ? 'bg-emerald-500 text-white' : (darkMode ? 'bg-white/10 text-slate-400' : 'bg-slate-200 text-slate-600')}`}>
                        {newNotifyOnHit ? 'ON' : 'OFF'}
                      </span>
                    </div>
                    <p className="text-[10px] font-black tracking-tight leading-tight">Notify</p>
                    <p className={`text-[8px] leading-tight truncate ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>Push alert</p>
                  </button>

                  {/* Approval Mode */}
                  <button
                    type="button"
                    onClick={() => setNewApprovalMode(!newApprovalMode)}
                    className={`p-2 rounded-lg border text-left transition ${
                      newApprovalMode 
                        ? (darkMode ? 'bg-amber-500/20 border-amber-500/40 text-amber-300' : 'bg-amber-50 border-amber-200 text-amber-700') 
                        : (darkMode ? 'bg-white/5 border-white/10 text-slate-400 hover:border-white/20' : 'bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100')
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <Zap size={13} className={newApprovalMode ? 'text-amber-500' : ''} />
                      <span className={`text-[9px] font-black uppercase px-1.5 py-0.2 rounded ${newApprovalMode ? 'bg-amber-500 text-slate-950 font-black' : (darkMode ? 'bg-white/10 text-slate-400' : 'bg-slate-200 text-slate-600')}`}>
                        {newApprovalMode ? 'ON' : 'OFF'}
                      </span>
                    </div>
                    <p className="text-[10px] font-black tracking-tight leading-tight">Approval</p>
                    <p className={`text-[8px] leading-tight truncate ${darkMode ? 'text-slate-400' : 'text-slate-500'}`}>Ask before send</p>
                  </button>
                </div>
              </div>
            </div>

            {/* Action Buttons - Sticky Footer for Mobile Visibility */}
            <div className={`sticky bottom-0 z-30 mt-6 pt-4 pb-2 border-t flex gap-3 ${
              darkMode ? 'bg-neutral-900/95 border-white/10 backdrop-blur-md' : 'bg-white/95 border-slate-200 backdrop-blur-md'
            }`}>
              <motion.button 
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.95 }}
                type="button"
                onClick={handleSave}
                className="flex-2 bg-blue-600 hover:bg-blue-500 text-white py-3.5 px-6 rounded-xl font-black uppercase tracking-widest text-xs shadow-lg shadow-blue-500/30 transition flex items-center justify-center gap-2"
              >
                <Zap size={14} />
                <span>{editingKeyword ? "Update Rule" : "Save Rule"}</span>
              </motion.button>
              <motion.button 
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.95 }}
                type="button"
                onClick={onCancel}
                className={`flex-1 px-4 py-3.5 rounded-xl font-black uppercase tracking-widest text-xs transition border ${
                  darkMode ? 'bg-white/5 text-slate-300 border-white/10 hover:bg-white/10' : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200'
                }`}
              >
                Cancel
              </motion.button>
            </div>
    </div>
  );
};

export default memo(AddKeywordSection);

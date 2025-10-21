const { ipcRenderer } = require('electron');

document.addEventListener('DOMContentLoaded', () => {
    // --- Global Elements ---
    const navLinks = document.querySelectorAll('nav .nav-link');
    const chatTab = document.getElementById('chat');
    const configTab = document.getElementById('config');

    // --- Tab Navigation Logic ---
    navLinks.forEach(link => {
        link.addEventListener('click', (e) => {
            e.preventDefault();
            const page = e.target.getAttribute('data-page');

            navLinks.forEach(l => l.classList.remove('active'));
            e.target.classList.add('active');

            if (page === 'config') {
                chatTab.classList.remove('d-flex');
                chatTab.classList.add('d-none');
                configTab.classList.remove('d-none');
            } else {
                configTab.classList.add('d-none');
                chatTab.classList.remove('d-none');
                chatTab.classList.add('d-flex');
            }
        });
    });

    // --- CHAT LOGIC ---
    const chatInput = document.getElementById('chat-input');
    const sendButton = document.getElementById('send-button');
    const chatMessages = document.getElementById('chat-messages');
    const newConversationButton = document.getElementById('new-conversation');
    const replayTtsButton = document.getElementById('replay-tts');
    const stopTtsButton = document.getElementById('stop-tts');
    let conversationHistory = [];
    let currentLlmMessageElement = null;
    let config = {};
    let sentenceBuffer = '';
    
    // --- TTS State Management ---
    let lastMessageSentences = [];
    let lastMessageAudioCache = [];
    let playableAudioQueue = [];
    let ttsRequestQueue = [];
    let isPlaying = false;
    let isFetchingTTS = false;
    let stopPlayback = false;
    let currentPlayingAudio = null;

    async function initializeChat() {
        config = await ipcRenderer.invoke('config:get', 'settings') || {};
        conversationHistory = await ipcRenderer.invoke('config:get', 'conversation') || [];
        displayConversation();
    }

    function saveConversationHistory() {
        ipcRenderer.invoke('config:set', { key: 'conversation', value: conversationHistory });
    }

    function displayConversation() {
        chatMessages.innerHTML = '';
        conversationHistory.forEach(msg => appendMessage(msg.role, msg.content));
        scrollToBottom();
    }

    function appendMessage(role, content) {
        const messageElement = document.createElement('div');
        messageElement.classList.add('message', role === 'user' ? 'user-message' : 'llm-message');
        messageElement.textContent = content;
        chatMessages.appendChild(messageElement);
        scrollToBottom();
        return messageElement;
    }

    function updateStreamingMessage(isFirstChunk, chunk) {
        if (currentLlmMessageElement) {
            if (isFirstChunk) {
                currentLlmMessageElement.classList.remove('loading');
                currentLlmMessageElement.innerHTML = ''; // Clear spinner
            }
            currentLlmMessageElement.textContent += chunk;
            scrollToBottom();
        }
    }
    
    function scrollToBottom() {
        chatMessages.scrollTop = chatMessages.scrollHeight;
    }

    async function handleSendMessage() {
        const userInput = chatInput.value.trim();
        if (!userInput) return;

        appendMessage('user', userInput);
        conversationHistory.push({ role: 'user', content: userInput });
        chatInput.value = '';

        // --- Create loading bubble ---
        currentLlmMessageElement = appendMessage('assistant', '');
        currentLlmMessageElement.classList.add('loading');
        currentLlmMessageElement.innerHTML = '<div class="spinner-border spinner-border-sm" role="status"><span class="visually-hidden">Loading...</span></div>';
        
        let fullResponse = '';
        let isFirstChunk = true;
        
        lastMessageSentences = [];
        lastMessageAudioCache = [];
        sentenceBuffer = '';
        ttsRequestQueue = [];
        playableAudioQueue = [];
        stopPlayback = false;

        try {
            const maxMemory = parseInt(config.maxMemory, 10) || 2048;
            let currentMemory = 0;
            const messagesToSend = [];

            for (let i = conversationHistory.length - 1; i >= 0; i--) {
                const msg = conversationHistory[i];
                const msgMemory = msg.content.length;
                if (currentMemory + msgMemory > maxMemory) break;
                messagesToSend.unshift(msg);
                currentMemory += msgMemory;
            }

            const messages = [
                { role: 'system', content: config.systemPrompt || 'You are a helpful assistant.' },
                ...messagesToSend
            ];

            const response = await fetch(`${config.ollamaEndpoint}/api/chat`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: config.llmModel, messages, stream: true }),
            });

            if (!response.ok) throw new Error(`Ollama API error: ${response.statusText}`);

            const reader = response.body.getReader();
            const decoder = new TextDecoder();

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                const chunk = decoder.decode(value, { stream: true });
                const lines = chunk.split('\n').filter(line => line.trim() !== '');

                for (const line of lines) {
                    try {
                        const parsed = JSON.parse(line);
                        if (parsed.message && parsed.message.content) {
                            const contentChunk = parsed.message.content;
                            fullResponse += contentChunk;
                            updateStreamingMessage(isFirstChunk, contentChunk);
                            if(isFirstChunk) isFirstChunk = false;
                            sentenceBuffer += contentChunk;
                            processSentenceBufferForTTS();
                        }
                    } catch (e) {
                        console.error('Error parsing streaming line:', line, e);
                    }
                }
            }
            if (sentenceBuffer.trim() && !config.ttsFullMessage) {
                const sentence = sentenceBuffer.trim();
                lastMessageSentences.push(sentence);
                if (config.ttsEnabled) {
                    ttsRequestQueue.push(sentence);
                    manageTtsFetchingLoop();
                }
            }
        } catch (error) {
            console.error('Error:', error);
            if (currentLlmMessageElement) {
                currentLlmMessageElement.classList.remove('loading');
                currentLlmMessageElement.innerHTML = `<strong class="text-danger">Error: ${error.message}</strong>`;
            }
        } finally {
            if (isFirstChunk) { // If there was an error before any response
                currentLlmMessageElement.classList.remove('loading');
                if(!currentLlmMessageElement.textContent) currentLlmMessageElement.remove();
            }
            conversationHistory.push({ role: 'assistant', content: fullResponse });
            saveConversationHistory();
            currentLlmMessageElement = null;

            if (config.ttsEnabled && config.ttsFullMessage && fullResponse.trim()) {
                lastMessageSentences.push(fullResponse.trim());
                ttsRequestQueue.push(fullResponse.trim());
                manageTtsFetchingLoop();
            }
        }
    }
    
    function processSentenceBufferForTTS() {
        if (config.ttsFullMessage) return;

        const sentenceEndRegex = /(?<=[.!?])\s+/;
        let sentences = sentenceBuffer.split(sentenceEndRegex);

        if (sentences.length > 1) {
            for (let i = 0; i < sentences.length - 1; i++) {
                const sentence = sentences[i].trim();
                if (sentence) {
                    lastMessageSentences.push(sentence);
                    if (config.ttsEnabled) {
                         ttsRequestQueue.push(sentence);
                         manageTtsFetchingLoop();
                    }
                }
            }
            sentenceBuffer = sentences[sentences.length - 1];
        }
    }
    
    async function manageTtsFetchingLoop() {
        if (isFetchingTTS || !config.ttsEnabled) return;
        isFetchingTTS = true;
        
        while(ttsRequestQueue.length > 0) {
            const textToFetch = ttsRequestQueue.shift();
            await fetchAndPrepareAudio(textToFetch);
            managePlaybackLoop();
        }

        isFetchingTTS = false;
    }

    async function fetchAndPrepareAudio(text) {
        if (!config.inworldApiKey || !config.inworldVoiceId) return;
        try {
            const url = "https://api.inworld.ai/tts/v1/voice";
            const payload = {
                text: text,
                voiceId: config.inworldVoiceId,
                modelId: config.inworldModelId,
                temperature: 0.9,
                audio_config: { speakingRate: 1, audio_encoding: "MP3" }
            };
            const response = await fetch(url, {
                method: 'POST',
                headers: {
                    'Authorization': `Basic ${config.inworldApiKey}`,
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });
            if (!response.ok) {
                 const errorBody = await response.text();
                 throw new Error(`Inworld API error: ${response.statusText} - ${errorBody}`);
            }
            const data = await response.json();
            if (data.audioContent) {
                lastMessageAudioCache.push(data.audioContent);
                const audio = new Audio("data:audio/mp3;base64," + data.audioContent);
                playableAudioQueue.push({ text, audio });
            }
        } catch (error) {
            console.error("TTS Fetching Error:", error);
        }
    }

    function managePlaybackLoop() {
        if (isPlaying) return;
        processAudioQueue();
    }

    function processAudioQueue() {
        if (stopPlayback) {
            // This flag is now handled by the stop button's immediate action
            return;
        }

        if (playableAudioQueue.length === 0) {
            isPlaying = false;
            const lastLlmMsg = document.querySelector('.llm-message:last-child');
            if(lastLlmMsg) lastLlmMsg.innerHTML = lastLlmMsg.textContent; // Clear highlight
            return;
        }
    
        isPlaying = true;
        const { text, audio } = playableAudioQueue.shift();
        currentPlayingAudio = audio;
        
        const lastLlmMsg = document.querySelector('.llm-message:last-child');
        if (lastLlmMsg) {
            const content = lastLlmMsg.textContent;
            if (content.includes(text)) {
                lastLlmMsg.innerHTML = content.replace(text, `<span class="highlight">${text}</span>`);
            }
        }
        
        audio.play();
        audio.onended = () => {
            currentPlayingAudio = null;
            processAudioQueue();
        };
        audio.onerror = (e) => {
            console.error("Audio playback error", e);
            currentPlayingAudio = null;
            processAudioQueue();
        };
    }
    
    replayTtsButton.addEventListener('click', () => {
        if (isPlaying || lastMessageAudioCache.length === 0) return;
        
        stopPlayback = false;
        playableAudioQueue = [];

        for (let i = 0; i < lastMessageAudioCache.length; i++) {
            const text = lastMessageSentences[i];
            const audioContent = lastMessageAudioCache[i];
            const audio = new Audio("data:audio/mp3;base64," + audioContent);
            playableAudioQueue.push({ text, audio });
        }
        
        managePlaybackLoop();
    });
    
    stopTtsButton.addEventListener('click', () => {
        stopPlayback = true;

        if (currentPlayingAudio) {
            currentPlayingAudio.pause();
            currentPlayingAudio.currentTime = 0;
            currentPlayingAudio = null;
        }
        
        playableAudioQueue = [];
        ttsRequestQueue = [];
        isPlaying = false;
        
        const highlighted = document.querySelector('.llm-message span.highlight');
        if (highlighted) {
            const parent = highlighted.parentElement;
            parent.innerHTML = parent.textContent;
        }
        
        // Reset flag after a moment to allow any async operations to cease
        setTimeout(() => { stopPlayback = false; }, 100);
    });

    sendButton.addEventListener('click', handleSendMessage);
    chatInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSendMessage();
        }
    });
    
    newConversationButton.addEventListener('click', () => {
        conversationHistory = [];
        saveConversationHistory();
        displayConversation();
    });

    // --- CONFIG LOGIC ---
    const ollamaEndpointInput = document.getElementById('ollama-endpoint');
    const llmModelInput = document.getElementById('llm-model');
    const maxMemoryInput = document.getElementById('max-memory');
    const systemPromptInput = document.getElementById('system-prompt');
    const ttsEnabledCheckbox = document.getElementById('tts-enabled');
    const ttsFullMessageCheckbox = document.getElementById('tts-full-message');
    const inworldApiKeyInput = document.getElementById('inworld-api-key');
    const inworldVoiceIdInput = document.getElementById('inworld-voice-id');
    const inworldModelIdInput = document.getElementById('inworld-model-id');
    const saveConfigButton = document.getElementById('save-config');
    const configStatus = document.getElementById('config-status');

    async function loadConfig() {
        const loadedConfig = await ipcRenderer.invoke('config:get', 'settings');
        if (loadedConfig) {
            ollamaEndpointInput.value = loadedConfig.ollamaEndpoint || '';
            llmModelInput.value = loadedConfig.llmModel || '';
            maxMemoryInput.value = loadedConfig.maxMemory || '2048';
            systemPromptInput.value = loadedConfig.systemPrompt || 'You are a helpful assistant.';
            ttsEnabledCheckbox.checked = loadedConfig.ttsEnabled || false;
            ttsFullMessageCheckbox.checked = loadedConfig.ttsFullMessage || false;
            inworldApiKeyInput.value = loadedConfig.inworldApiKey || '';
            inworldVoiceIdInput.value = loadedConfig.inworldVoiceId || '';
            inworldModelIdInput.value = loadedConfig.inworldModelId || '';
        }
    }

    saveConfigButton.addEventListener('click', () => {
        const newConfig = {
            ollamaEndpoint: ollamaEndpointInput.value,
            llmModel: llmModelInput.value,
            maxMemory: maxMemoryInput.value,
            systemPrompt: systemPromptInput.value,
            ttsEnabled: ttsEnabledCheckbox.checked,
            ttsFullMessage: ttsFullMessageCheckbox.checked,
            inworldApiKey: inworldApiKeyInput.value,
            inworldVoiceId: inworldVoiceIdInput.value,
            inworldModelId: inworldModelIdInput.value,
        };
        ipcRenderer.invoke('config:set', { key: 'settings', value: newConfig });
        config = newConfig; 
        configStatus.textContent = 'Configuration saved!';
        setTimeout(() => { configStatus.textContent = ''; }, 3000);
    });

    // --- INITIALIZE APP ---
    initializeChat();
    loadConfig();
});


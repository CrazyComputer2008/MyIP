<template>
    <div class="my-4 space-y-4">
        <p class="text-sm text-muted-foreground leading-relaxed">{{ t('torCheck.Note') }}</p>
        <div class="space-y-2">
            <Label for="torCheckIp">{{ t('torCheck.InputLabel') }}</Label>
            <div class="flex items-center gap-2">
                <Input id="torCheckIp" v-model="ip" type="text" class="font-mono"
                    autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
                    :placeholder="torCheckPlaceholder" :disabled="loading"
                    :aria-invalid="Boolean(errorMsg)" @keyup.enter="submit" />
                <Button variant="action" class="cursor-pointer shrink-0" :disabled="loading || !ip.trim()"
                    @click="submit">
                    <Spinner v-if="loading" />
                    <Search v-else class="size-4 shrink-0" />
                    <span class="sr-only">{{ t('torCheck.Lookup') }}</span>
                </Button>
            </div>
            <p v-if="errorMsg" class="text-sm text-destructive">{{ errorMsg }}</p>
        </div>

        <section v-if="result" class="rounded-lg border bg-card p-4 space-y-3">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="min-w-0">
                    <div class="text-xs text-muted-foreground">{{ t('torCheck.QueryIP') }}</div>
                    <div class="font-mono text-lg font-semibold break-all">{{ result.ip }}</div>
                </div>
                <span class="rounded-full border px-2.5 py-1 text-xs font-medium"
                    :class="result.status === 'listed'
                        ? 'border-warning/30 bg-warning/10 text-warning'
                        : 'border-success/30 bg-success/10 text-success'">
                    {{ t('torCheck.status.' + result.status) }}
                </span>
            </div>
            <div v-if="result.fingerprints.length" class="space-y-2">
                <div class="text-sm font-medium">{{ t('torCheck.Fingerprints') }}</div>
                <div v-for="fingerprint in result.fingerprints" :key="fingerprint"
                    class="rounded bg-muted/40 p-2 font-mono text-xs break-all">{{ fingerprint }}</div>
            </div>
            <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span>{{ t('torCheck.CheckedAt', { time: checkedAt }) }}</span>
                <a :href="result.source.url" target="_blank" rel="noopener"
                    class="underline underline-offset-2 hover:text-foreground">{{ t('torCheck.Source') }}</a>
            </div>
        </section>
        <p v-if="result" class="m-0 text-xs text-muted-foreground leading-relaxed">{{ t('torCheck.Disclaimer') }}</p>
    </div>
</template>

<script setup>
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { isValidIPv4, isUsablePublicIP } from '@/utils/ip/valid-ip.js';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Search } from '@lucide/vue';

const { t, locale } = useI18n();
const ip = ref('1.1.1.1');
const loading = ref(false);
const result = ref(null);
const errorMsg = ref('');
const checkedAt = ref('');
const torCheckPlaceholder = '8.8.8.8';

const submit = async () => {
    const value = ip.value.trim();
    result.value = null;
    errorMsg.value = '';
    if (!isValidIPv4(value) || !isUsablePublicIP(value)) {
        errorMsg.value = t('torCheck.InvalidIP');
        return;
    }

    loading.value = true;
    try {
        const response = await fetch('/api/tor-exit-check?ip=' + encodeURIComponent(value));
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(t('torCheck.FetchError'));
        result.value = body;
        checkedAt.value = new Intl.DateTimeFormat(locale.value, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date(body.checkedAt));
    } catch (error) {
        errorMsg.value = error.message || t('torCheck.FetchError');
    } finally {
        loading.value = false;
    }
};
</script>

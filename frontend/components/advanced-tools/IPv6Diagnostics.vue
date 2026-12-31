<template>
    <div class="my-4 space-y-4">
        <p class="text-sm text-muted-foreground leading-relaxed">{{ t('ipv6diag.Note') }}</p>

        <div class="flex flex-wrap items-center gap-2">
            <Button variant="action" class="cursor-pointer" :disabled="loading" @click="runTest">
                <Spinner v-if="loading" />
                <RefreshCw v-else class="size-4" />
                {{ t('ipv6diag.Run') }}
            </Button>
            <span v-if="checkedAt" class="text-xs text-muted-foreground">{{ t('ipv6diag.CheckedAt', { time: checkedAt }) }}</span>
        </div>
        <p v-if="errorMsg" class="text-sm text-destructive">{{ errorMsg }}</p>

        <div v-if="results" class="grid gap-3 sm:grid-cols-2">
            <section v-for="family in families" :key="family.key"
                class="rounded-lg border bg-card p-4 space-y-3 min-w-0">
                <div class="flex items-center justify-between gap-2">
                    <h2 class="m-0 text-base font-semibold">{{ family.label }}</h2>
                    <span class="rounded-full border px-2.5 py-1 text-xs font-medium"
                        :class="results[family.key].ok
                            ? 'border-success/30 bg-success/10 text-success'
                            : 'border-warning/30 bg-warning/10 text-warning'">
                        {{ results[family.key].ok ? t('ipv6diag.status.available') : t('ipv6diag.status.notDetected') }}
                    </span>
                </div>
                <div v-if="results[family.key].ok" class="space-y-1">
                    <div class="font-mono text-sm break-all">{{ results[family.key].ip }}</div>
                    <div class="text-xs text-muted-foreground">{{ t('ipv6diag.Latency', { ms: results[family.key].latency }) }}</div>
                </div>
                <p v-else class="m-0 text-sm text-muted-foreground">{{ t('ipv6diag.UnavailableDetail') }}</p>
            </section>
        </div>

        <div v-if="results" class="rounded-lg border bg-muted/30 p-3 text-xs text-muted-foreground leading-relaxed">
            {{ t('ipv6diag.Disclaimer') }}
            <a href="https://www.ipify.org/" target="_blank" rel="noopener" class="underline underline-offset-2">{{ t('ipv6diag.Source') }}</a>.
        </div>
    </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { RefreshCw } from '@lucide/vue';

const { t, locale } = useI18n();
const loading = ref(false);
const results = ref(null);
const errorMsg = ref('');
const checkedAt = ref('');

const families = computed(() => [
    { key: 'ipv4', label: t('ipv6diag.IPv4') },
    { key: 'ipv6', label: t('ipv6diag.IPv6') },
]);

const probe = async (url) => {
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
        const response = await fetch(url, {
            headers: { Accept: 'application/json' },
            cache: 'no-store',
            mode: 'cors',
            signal: controller.signal,
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const body = await response.json();
        if (!body || typeof body.ip !== 'string' || !body.ip.trim()) throw new Error('Invalid IP response');
        return { ok: true, ip: body.ip.trim(), latency: Math.round(performance.now() - started) };
    } catch {
        return { ok: false, ip: null, latency: null };
    } finally {
        clearTimeout(timer);
    }
};

const runTest = async () => {
    if (loading.value) return;
    loading.value = true;
    errorMsg.value = '';
    results.value = null;
    try {
        const [ipv4, ipv6] = await Promise.all([
            probe('https://api.ipify.org?format=json'),
            probe('https://api6.ipify.org?format=json'),
        ]);
        results.value = { ipv4, ipv6 };
        checkedAt.value = new Intl.DateTimeFormat(locale.value, { hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(new Date());
    } catch {
        errorMsg.value = t('ipv6diag.FetchError');
    } finally {
        loading.value = false;
    }
};
</script>

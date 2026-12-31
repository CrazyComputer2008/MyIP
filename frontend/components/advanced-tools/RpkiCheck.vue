<template>
    <div class="my-4 space-y-4">
        <p class="text-sm text-muted-foreground leading-relaxed">{{ t('rpkiCheck.Note') }}</p>

        <div class="space-y-2">
            <Label for="rpkiCheckIp">{{ t('rpkiCheck.InputLabel') }}</Label>
            <div class="flex items-center gap-2">
                <Input id="rpkiCheckIp" v-model="ip" type="text" class="font-mono"
                    autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
                    :placeholder="t('rpkiCheck.Placeholder')" :disabled="loading"
                    :aria-invalid="Boolean(errorMsg)" @keyup.enter="submit" />
                <Button variant="action" class="cursor-pointer shrink-0" :disabled="loading || !ip.trim()"
                    @click="submit">
                    <Spinner v-if="loading" />
                    <Search v-else class="size-4 shrink-0" />
                    <span class="sr-only">{{ t('rpkiCheck.Lookup') }}</span>
                </Button>
            </div>
            <p v-if="errorMsg" class="text-sm text-destructive">{{ errorMsg }}</p>
        </div>

        <div v-if="result" class="space-y-3">
            <section class="rounded-lg border bg-card p-4 space-y-3">
                <div class="flex flex-wrap items-start justify-between gap-3">
                    <div class="min-w-0 space-y-1">
                        <div class="text-xs text-muted-foreground">{{ t('rpkiCheck.QueryIP') }}</div>
                        <div class="font-mono text-lg font-semibold break-all">{{ result.ip }}</div>
                    </div>
                    <a :href="sourceUrl" target="_blank" rel="noopener"
                        class="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
                        {{ t('rpkiCheck.Source') }}
                    </a>
                </div>

                <div v-if="result.status === 'not_routed'" class="rounded-md bg-muted/50 p-3 text-sm text-muted-foreground">
                    {{ t('rpkiCheck.NotRouted') }}
                </div>

                <template v-else>
                    <div class="space-y-1">
                        <div class="text-xs text-muted-foreground">{{ t('rpkiCheck.Prefix') }}</div>
                        <div class="font-mono text-base font-semibold">{{ result.prefix }}</div>
                    </div>

                    <div class="space-y-3">
                        <div v-for="origin in result.origins" :key="origin.asn"
                            class="rounded-md border p-3 space-y-2">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                                <span class="font-mono font-semibold">AS{{ origin.asn }}</span>
                                <span class="inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium"
                                    :class="statusClass(origin.status)">
                                    {{ t('rpkiCheck.status.' + origin.status) }}
                                </span>
                            </div>
                            <p v-if="origin.description" class="m-0 text-sm text-muted-foreground leading-relaxed">
                                {{ origin.description }}
                            </p>

                            <div v-if="origin.roas.length" class="space-y-1.5 pt-1">
                                <div class="text-xs font-medium text-muted-foreground">{{ t('rpkiCheck.ROAs') }}</div>
                                <div v-for="(roa, index) in origin.roas" :key="index"
                                    class="grid grid-cols-[minmax(0,1fr)_auto] gap-2 rounded bg-muted/40 px-2.5 py-2 text-xs">
                                    <span class="font-mono break-all">{{ roa.prefix }}</span>
                                    <span class="font-mono text-muted-foreground">
                                        AS{{ roa.origin || '—' }}<template v-if="roa.maxLength !== null"> · max /{{ roa.maxLength }}</template>
                                    </span>
                                </div>
                            </div>
                            <p v-else-if="origin.status === 'unknown'" class="m-0 text-xs text-muted-foreground">
                                {{ t('rpkiCheck.NoROA') }}
                            </p>
                        </div>
                    </div>

                    <p v-if="result.truncated" class="m-0 text-xs text-warning">
                        {{ t('rpkiCheck.Truncated', { shown: result.origins.length, total: result.originCount }) }}
                    </p>
                </template>
            </section>
            <p class="m-0 text-xs text-muted-foreground leading-relaxed">{{ t('rpkiCheck.Disclaimer') }}</p>
        </div>
    </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { isValidIP, isUsablePublicIP } from '@/utils/ip/valid-ip.js';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Search } from '@lucide/vue';

const { t } = useI18n();
const ip = ref('1.1.1.1');
const loading = ref(false);
const errorMsg = ref('');
const result = ref(null);

const sourceUrl = computed(() => result.value?.source?.url || 'https://stat.ripe.net/');

const statusClasses = {
    valid: 'border-success/30 bg-success/10 text-success',
    invalid_asn: 'border-destructive/30 bg-destructive/10 text-destructive',
    invalid_length: 'border-destructive/30 bg-destructive/10 text-destructive',
    unknown: 'border-muted-foreground/30 bg-muted/40 text-muted-foreground',
    unavailable: 'border-warning/30 bg-warning/10 text-warning',
};

const statusClass = (status) => statusClasses[status] || statusClasses.unavailable;

const submit = async () => {
    const value = ip.value.trim();
    errorMsg.value = '';
    result.value = null;

    if (!isValidIP(value) || !isUsablePublicIP(value)) {
        errorMsg.value = t('rpkiCheck.InvalidIP');
        return;
    }

    loading.value = true;
    try {
        const response = await fetch('/api/rpki-check?ip=' + encodeURIComponent(value));
        const body = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(response.status === 400 ? t('rpkiCheck.InvalidIP') : t('rpkiCheck.FetchError'));
        }
        result.value = body;
    } catch (error) {
        errorMsg.value = error.message || t('rpkiCheck.FetchError');
    } finally {
        loading.value = false;
    }
};
</script>

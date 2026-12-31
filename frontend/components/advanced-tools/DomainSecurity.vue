<template>
    <div class="my-4 space-y-4">
        <p class="text-sm text-muted-foreground leading-relaxed">{{ t('domainSecurity.Note') }}</p>

        <div class="space-y-2">
            <Label for="domainSecurityDomain">{{ t('domainSecurity.DomainLabel') }}</Label>
            <Input id="domainSecurityDomain" v-model="domain" type="text" class="font-mono"
                autocomplete="url" autocorrect="off" autocapitalize="off" spellcheck="false"
                :placeholder="t('domainSecurity.DomainPlaceholder')" :disabled="loading"
                :aria-invalid="Boolean(errorMsg)" @keyup.enter="submit" />
            <Label for="domainSecurityDkim" class="block pt-1">{{ t('domainSecurity.DkimSelectorLabel') }}</Label>
            <div class="flex items-center gap-2">
                <Input id="domainSecurityDkim" v-model="dkimSelector" type="text" class="font-mono"
                    autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"
                    :placeholder="t('domainSecurity.DkimSelectorPlaceholder')" :disabled="loading"
                    @keyup.enter="submit" />
                <Button variant="action" class="cursor-pointer shrink-0" :disabled="loading || !domain.trim()"
                    @click="submit">
                    <Spinner v-if="loading" />
                    <Search v-else class="size-4 shrink-0" />
                    <span class="sr-only">{{ t('domainSecurity.Lookup') }}</span>
                </Button>
            </div>
            <p class="text-xs text-muted-foreground">{{ t('domainSecurity.DkimSelectorHint') }}</p>
            <p v-if="errorMsg" class="text-sm text-destructive">{{ errorMsg }}</p>
        </div>

        <div v-if="result" class="space-y-4">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="font-mono text-lg font-semibold break-all">{{ result.domain }}</div>
                <a :href="result.source.url" target="_blank" rel="noopener"
                    class="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
                    {{ t('domainSecurity.Source') }}
                </a>
            </div>

            <section class="rounded-lg border bg-card p-4 space-y-3">
                <div>
                    <h2 class="m-0 text-base font-semibold">{{ t('domainSecurity.DnsTitle') }}</h2>
                    <p class="mt-1 text-xs text-muted-foreground">{{ t('domainSecurity.DnsNote') }}</p>
                </div>
                <div class="grid gap-3 sm:grid-cols-2">
                    <div v-for="item in dnsRows" :key="item.key" class="rounded-md bg-muted/30 p-3 min-w-0 space-y-2">
                        <div class="flex items-center justify-between gap-2">
                            <span class="text-sm font-medium">{{ item.label }}</span>
                            <span class="text-xs text-muted-foreground">{{ item.value }}</span>
                        </div>
                        <ul v-if="item.records.length" class="space-y-1">
                            <li v-for="record in item.records" :key="record"
                                class="font-mono text-xs break-all text-muted-foreground">{{ record }}</li>
                        </ul>
                        <p v-else class="m-0 text-xs text-muted-foreground">{{ t('domainSecurity.NoRecords') }}</p>
                    </div>
                </div>
            </section>

            <section class="rounded-lg border bg-card p-4 space-y-3">
                <div>
                    <h2 class="m-0 text-base font-semibold">{{ t('domainSecurity.MailTitle') }}</h2>
                    <p class="mt-1 text-xs text-muted-foreground">{{ t('domainSecurity.MailNote') }}</p>
                </div>
                <div class="divide-y">
                    <div v-for="item in mailRows" :key="item.key" class="py-3 first:pt-0 last:pb-0 space-y-2">
                        <div class="flex flex-wrap items-center justify-between gap-2">
                            <span class="text-sm font-medium">{{ item.label }}</span>
                            <span class="rounded-full border px-2.5 py-1 text-xs font-medium"
                                :class="statusClass(item.status)">{{ statusLabel(item.status) }}</span>
                        </div>
                        <p v-if="item.detail" class="m-0 text-xs text-muted-foreground">{{ item.detail }}</p>
                        <ul v-if="item.records.length" class="space-y-1">
                            <li v-for="record in item.records" :key="record"
                                class="rounded bg-muted/30 px-2.5 py-2 font-mono text-xs break-all">{{ record }}</li>
                        </ul>
                    </div>
                </div>
            </section>

            <p class="m-0 text-xs text-muted-foreground leading-relaxed">{{ t('domainSecurity.Disclaimer') }}</p>
        </div>
    </div>
</template>

<script setup>
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Search } from '@lucide/vue';

const { t } = useI18n();
const domain = ref('example.com');
const dkimSelector = ref('');
const loading = ref(false);
const errorMsg = ref('');
const result = ref(null);

const normalizeDomain = (raw) => {
    const value = raw.trim();
    if (!value) return '';
    try {
        const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'https://' + value);
        return url.hostname.toLowerCase().replace(/\.$/, '');
    } catch {
        return value.toLowerCase().replace(/\.$/, '');
    }
};

const dnsRows = computed(() => {
    if (!result.value) return [];
    return ['A', 'AAAA', 'NS', 'MX', 'CAA'].map((key) => ({
        key,
        label: t('domainSecurity.records.' + key),
        value: t('domainSecurity.RecordCount', { count: result.value.records[key].length }),
        records: result.value.records[key],
    }));
});

const mailRows = computed(() => {
    if (!result.value) return [];
    const mail = result.value.mail;
    return [
        { key: 'spf', label: t('domainSecurity.mail.spf'), status: mail.spf.status, records: mail.spf.records, detail: '' },
        { key: 'dmarc', label: t('domainSecurity.mail.dmarc'), status: mail.dmarc.status, records: mail.dmarc.records, detail: mail.dmarc.policy ? t('domainSecurity.DmarcPolicy', { policy: mail.dmarc.policy.toUpperCase() }) : '' },
        { key: 'dkim', label: t('domainSecurity.mail.dkim'), status: mail.dkim.status, records: mail.dkim.records, detail: mail.dkim.selector ? t('domainSecurity.DkimSelectorUsed', { selector: mail.dkim.selector }) : t('domainSecurity.DkimSelectorNeeded') },
        { key: 'mtaSts', label: t('domainSecurity.mail.mtaSts'), status: mail.mtaSts.status, records: mail.mtaSts.records, detail: '' },
        { key: 'tlsRpt', label: t('domainSecurity.mail.tlsRpt'), status: mail.tlsRpt.status, records: mail.tlsRpt.records, detail: '' },
    ];
});

const statusLabels = {
    validated: 'validated',
    unsigned: 'unsigned',
    unvalidated: 'unvalidated',
    validation_error: 'validationError',
    unavailable: 'unavailable',
    present: 'present',
    missing: 'missing',
    multiple: 'multiple',
    not_checked: 'notChecked',
};

const statusLabel = (status) => t('domainSecurity.status.' + (statusLabels[status] || 'unavailable'));
const statusClass = (status) => {
    if (['validated', 'present'].includes(status)) return 'border-success/30 bg-success/10 text-success';
    if (['missing', 'unsigned', 'unvalidated', 'multiple', 'validation_error'].includes(status)) return 'border-warning/30 bg-warning/10 text-warning';
    return 'border-muted-foreground/30 bg-muted/40 text-muted-foreground';
};

const submit = async () => {
    const normalized = normalizeDomain(domain.value);
    errorMsg.value = '';
    result.value = null;
    if (!normalized) {
        errorMsg.value = t('domainSecurity.InvalidDomain');
        return;
    }
    if (dkimSelector.value.trim() && !/^[A-Za-z0-9_-]{1,63}$/.test(dkimSelector.value.trim())) {
        errorMsg.value = t('domainSecurity.InvalidSelector');
        return;
    }

    loading.value = true;
    try {
        const params = new URLSearchParams({ domain: normalized });
        if (dkimSelector.value.trim()) params.set('dkimSelector', dkimSelector.value.trim());
        const response = await fetch('/api/domain-security?' + params.toString());
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(response.status === 400 ? t('domainSecurity.InvalidDomain') : t('domainSecurity.FetchError'));
        result.value = body;
    } catch (error) {
        errorMsg.value = error.message || t('domainSecurity.FetchError');
    } finally {
        loading.value = false;
    }
};
</script>

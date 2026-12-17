/* Dated public producer/assessment excerpts, separate from live accounting. */
var ReviewedFinancialNotes = {
    identities: {susdat:'0xd166337499e176bbc38a1fbd113ab144e5bd2df7',syrupusdc:'0x80ac24aa929eaf5013f6436cda2a7ba190f5cc0b'},
    html: function(slug, record) {
        var e=CommonRenderer._escapeAttr;
        if (!record || record.schema_version!=='bm-reviewed-financial-notes/1' || record.asset_slug!==slug || record.chain_id!==1 || record.subject_address!==this.identities[slug] || !Array.isArray(record.items)) return '<p>Dated financial evidence unavailable or identity mismatch. Current accounting does not replace the missing receipt.</p>';
        return record.items.map(function(item) {
            var t=Date.parse(item.observed_at);
            if(!Number.isFinite(t) || typeof item.body!=='string' || !/^https:\/\/(?:etherscan.io|tidresearch.com)\//.test(item.source_url)) return '<p>Dated evidence withheld: invalid clock or source.</p>';
            return '<div class="panel" data-reviewed-financial-note><div class="panel-title">'+e(item.heading)+'</div><p>'+e(item.body)+'</p><p class="text-xs text-slate-500">Observed '+e(item.observed_at)+' · Ethereum block '+e(String(item.block))+'. Dated evidence; no current funded-capacity inference.</p><a href="'+e(item.source_url)+'" target="_blank" rel="noopener">Checked source ↗</a></div>';
        }).join('');
    },
    load: function(slug, targetId) {
        if(!this.identities[slug])return;
        var target=document.getElementById(targetId);if(!target)return;
        var id='reviewed-financial-notes-'+slug,prior=document.getElementById(id);if(prior)prior.remove();
        var slot=document.createElement('div');slot.id=id;target.prepend(slot);var self=this;
        fetch('data/'+slug+'_reviewed_financial_notes.json?review='+Math.floor(Date.now()/60000)).then(function(r){return r.ok?r.json():null;}).then(function(record){if(slot.isConnected)slot.innerHTML=self.html(slug,record);}).catch(function(){if(slot.isConnected)slot.innerHTML=self.html(slug,null);});
    }
};

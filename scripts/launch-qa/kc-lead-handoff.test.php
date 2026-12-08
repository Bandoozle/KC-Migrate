<?php
/**
 * Tests for wordpress/kosick-chat-lead-handoff/ against a small stand-in for the WordPress APIs it
 * uses (hooks, post meta, options, REST request/response). Runs the AI Chat Assistant's lead
 * creation order: wp_insert_post, meta, the notification through wp_mail, then _aca_notified.
 *
 *   php scripts/launch-qa/kc-lead-handoff.test.php
 *
 * Needs PHP 7.4+ and nothing else. Exits 1 on any failure.
 */

define( 'ABSPATH', __DIR__ );
define( 'DAY_IN_SECONDS', 86400 );

// --- Hooks -------------------------------------------------------------------------------------
$GLOBALS['hooks'] = array();
function add_filter( $tag, $cb, $prio = 10, $args = 1 ) { $GLOBALS['hooks'][ $tag ][] = array( $cb, $args ); return true; }
function add_action( $tag, $cb, $prio = 10, $args = 1 ) { return add_filter( $tag, $cb, $prio, $args ); }
function apply_filters( $tag, $value, ...$rest ) {
	foreach ( $GLOBALS['hooks'][ $tag ] ?? array() as list( $cb, $n ) ) {
		$value = call_user_func_array( $cb, array_slice( array_merge( array( $value ), $rest ), 0, $n ) );
	}
	return $value;
}
function do_action( $tag, ...$args ) {
	foreach ( $GLOBALS['hooks'][ $tag ] ?? array() as list( $cb, $n ) ) {
		call_user_func_array( $cb, array_slice( $args, 0, $n ) );
	}
}

// --- Options and posts -------------------------------------------------------------------------
$GLOBALS['options'] = array();
function get_option( $k, $d = false ) { return $GLOBALS['options'][ $k ] ?? $d; }
function update_option( $k, $v, $autoload = null ) { $GLOBALS['options'][ $k ] = $v; return true; }

$GLOBALS['posts'] = array();
$GLOBALS['meta']  = array();
$GLOBALS['next_id'] = 100;
function wp_insert_post( $args ) {
	$id   = $GLOBALS['next_id']++;
	$post = (object) array(
		'ID'            => $id,
		'post_type'     => $args['post_type'],
		'post_title'    => $args['post_title'] ?? '',
		'post_content'  => $args['post_content'] ?? '',
		'post_date_gmt' => $args['post_date_gmt'] ?? gmdate( 'Y-m-d H:i:s', time() - 600 ),
	);
	$GLOBALS['posts'][ $id ] = $post;
	do_action( 'wp_insert_post', $id, $post, false );
	return $id;
}
function get_post_type( $id ) { return isset( $GLOBALS['posts'][ $id ] ) ? $GLOBALS['posts'][ $id ]->post_type : false; }
function get_post_meta( $id, $k, $single = false ) { return $GLOBALS['meta'][ $id ][ $k ] ?? ''; }
function update_post_meta( $id, $k, $v ) {
	$existed = array_key_exists( $k, $GLOBALS['meta'][ $id ] ?? array() );
	if ( $existed && $GLOBALS['meta'][ $id ][ $k ] === $v ) {
		return false;
	}
	$GLOBALS['meta'][ $id ][ $k ] = $v;
	do_action( $existed ? 'updated_post_meta' : 'added_post_meta', 1, $id, $k, $v );
	return true;
}
function get_posts( $q ) {
	$out = array();
	foreach ( $GLOBALS['posts'] as $p ) {
		if ( $p->post_type !== $q['post_type'] ) continue;
		if ( isset( $q['meta_key'] ) && get_post_meta( $p->ID, $q['meta_key'] ) !== $q['meta_value'] ) continue;
		$skip = false;
		foreach ( $q['meta_query'] ?? array() as $mq ) {
			if ( 'EXISTS' === $mq['compare'] && '' === get_post_meta( $p->ID, $mq['key'] ) ) $skip = true;
		}
		foreach ( $q['date_query'] ?? array() as $dq ) {
			if ( $p->post_date_gmt < $dq['after'] || $p->post_date_gmt > $dq['before'] ) $skip = true;
		}
		if ( $skip ) continue;
		$out[] = ( $q['fields'] ?? '' ) === 'ids' ? $p->ID : $p;
	}
	return $out;
}
// Like WordPress: reads the date in the site's timezone (Vancouver), which is wrong for *_gmt columns
function mysql2date( $f, $d ) { return ( new DateTime( $d, new DateTimeZone( 'America/Vancouver' ) ) )->format( $f ); }
function untrailingslashit( $s ) { return rtrim( $s, '/\\' ); }
function register_rest_route( $ns, $route, $args ) { $GLOBALS['routes'][ "/$ns$route" ] = $args; }

// --- REST --------------------------------------------------------------------------------------
class WP_REST_Request {
	private $route; private $headers; private $params; private $json;
	function __construct( $route, $headers = array(), $params = array(), $json = null ) {
		$this->route = $route; $this->headers = array_change_key_case( $headers ); $this->params = $params; $this->json = $json;
	}
	function get_route() { return $this->route; }
	function get_header( $k ) { return $this->headers[ strtolower( $k ) ] ?? null; }
	function get_param( $k ) { return $this->params[ $k ] ?? null; }
	function get_json_params() { return $this->json; }
}
class WP_REST_Response {
	public $data; public $status; public $headers = array();
	function __construct( $data = null, $status = 200 ) { $this->data = $data; $this->status = $status; }
	function get_data() { return $this->data; }
	function header( $k, $v ) { $this->headers[ $k ] = $v; }
}

// --- The AI Chat Assistant's lead creation, in its order ---------------------------------------
$GLOBALS['mail_sent'] = array();
function wp_mail( $to, $subject, $message, $headers = '' ) {
	$pre = apply_filters( 'pre_wp_mail', null, compact( 'to', 'subject', 'message', 'headers' ) );
	if ( null !== $pre ) return $pre;
	$GLOBALS['mail_sent'][] = $subject;
	return true;
}
function aca_create_lead( $name, $source = 'auto-detected' ) {
	$id = wp_insert_post( array( 'post_type' => 'aca_lead', 'post_title' => $name, 'post_content' => "[USER] Hi, I'm $name\n\n[ASSISTANT] Thanks!\n\n" ) );
	update_post_meta( $id, '_aca_email', strtolower( $name ) . '@example.com' );
	update_post_meta( $id, '_aca_source', $source );
	update_post_meta( $id, '_aca_public_id', 'lead_' . str_pad( dechex( $id ), 32, '0', STR_PAD_LEFT ) );
	$sent = wp_mail( 'info@kosick.com', "[Kosick Communications] New chat lead: $name", 'body' );
	update_post_meta( $id, '_aca_notified', $sent ? 'sent' : 'failed' );
	return $id;
}
/** One REST request as WordPress runs it: before_callbacks, the handler, then post_dispatch. */
function rest( $route, $headers, $handler ) {
	$request  = new WP_REST_Request( $route, $headers );
	apply_filters( 'rest_request_before_callbacks', null, array(), $request );
	$response = $handler();
	return apply_filters( 'rest_post_dispatch', $response, null, $request );
}
function public_id( $id ) { return get_post_meta( $id, '_aca_public_id' ); }

require dirname( __DIR__, 2 ) . '/wordpress/kosick-chat-lead-handoff/kosick-chat-lead-handoff.php';
do_action( 'rest_api_init' );

// --- Tests -------------------------------------------------------------------------------------
$failures = 0;
function check( $label, $ok ) {
	global $failures;
	echo ( $ok ? 'ok   ' : 'FAIL ' ) . $label . "\n";
	if ( ! $ok ) $failures++;
}
$secret = str_repeat( 'k3', 20 );
$good   = array( 'X-Kosick-Lead-Handoff' => $secret );

// No secret configured: nothing changes, even with a header
$GLOBALS['mail_sent'] = array();
$r = rest( '/aca/v1/chat', $good, function () { $id = aca_create_lead( 'Nobody' ); return new WP_REST_Response( array( 'lead_id' => public_id( $id ) ) ); } );
check( 'no secret set: WordPress emails the lead', count( $GLOBALS['mail_sent'] ) === 1 );
check( 'no secret set: no handoff header', ! isset( $r->headers['X-Kosick-Lead-Handoff'] ) );

update_option( 'kc_lead_handoff_secret', $secret );

// The widget on this site, or any request without the header
$GLOBALS['mail_sent'] = array();
$r  = rest( '/aca/v1/chat', array(), function () use ( &$plain ) { $plain = aca_create_lead( 'Plain' ); return new WP_REST_Response( array( 'lead_id' => public_id( $plain ) ) ); } );
check( 'without the header: WordPress emails the lead', count( $GLOBALS['mail_sent'] ) === 1 );
check( 'without the header: no handoff header in the answer', ! isset( $r->headers['X-Kosick-Lead-Handoff'] ) );
check( 'without the header: lead not marked handed over', '' === get_post_meta( $plain, '_kc_handoff' ) );
check( 'without the header: _aca_notified stays "sent"', 'sent' === get_post_meta( $plain, '_aca_notified' ) );

// Wrong secret
$GLOBALS['mail_sent'] = array();
$r = rest( '/aca/v1/chat', array( 'X-Kosick-Lead-Handoff' => str_repeat( 'x', 40 ) ), function () { $id = aca_create_lead( 'Wrong' ); return new WP_REST_Response( array( 'lead_id' => public_id( $id ) ) ); } );
check( 'wrong secret: WordPress emails the lead', count( $GLOBALS['mail_sent'] ) === 1 );
check( 'wrong secret: no handoff header', ! isset( $r->headers['X-Kosick-Lead-Handoff'] ) );

// Right secret on another route: not touched
$GLOBALS['mail_sent'] = array();
$r = rest( '/aca/v1/outcome', $good, function () { wp_mail( 'info@kosick.com', '[Kosick Communications] New chat lead: Other', 'b' ); return new WP_REST_Response( array() ); } );
check( 'other routes: not touched', count( $GLOBALS['mail_sent'] ) === 1 && ! isset( $r->headers['X-Kosick-Lead-Handoff'] ) );

// The handoff: conversation lead
$GLOBALS['mail_sent'] = array();
$r = rest( '/aca/v1/chat', $good, function () use ( &$handed ) {
	$handed = aca_create_lead( 'Sarah' );
	wp_mail( 'info@kosick.com', 'ACA monitoring: API key error', 'b' );
	return new WP_REST_Response( array( 'reply' => 'Thanks', 'lead_id' => public_id( $handed ), 'lead_captured' => true ) );
} );
check( 'handoff: the lead email is not sent', ! in_array( '[Kosick Communications] New chat lead: Sarah', $GLOBALS['mail_sent'], true ) );
check( 'handoff: other email in the same request is still sent', $GLOBALS['mail_sent'] === array( 'ACA monitoring: API key error' ) );
check( 'handoff: answer says accepted', 'accepted' === ( $r->headers['X-Kosick-Lead-Handoff'] ?? '' ) );
check( 'handoff: lead marked handed over', '' !== get_post_meta( $handed, '_kc_handoff' ) );
check( 'handoff: _aca_notified is "website"', 'website' === get_post_meta( $handed, '_aca_notified' ) );

// A later reply in the same conversation repeats the lead id: still the website's
$r = rest( '/aca/v1/chat', $good, function () use ( $handed ) { return new WP_REST_Response( array( 'reply' => 'More', 'lead_id' => public_id( $handed ) ) ); } );
check( 'later reply for a handed-over lead: accepted', 'accepted' === ( $r->headers['X-Kosick-Lead-Handoff'] ?? '' ) );

// The form after the conversation (legacy leadId is the post id)
$r = rest( '/aca/v1/lead', $good, function () use ( $handed ) { return new WP_REST_Response( array( 'success' => true, 'leadId' => $handed, 'lead_id' => public_id( $handed ) ) ); } );
check( 'form update of a handed-over lead: accepted', 'accepted' === ( $r->headers['X-Kosick-Lead-Handoff'] ?? '' ) );

// A lead WordPress emailed before the switch, continued after it: WordPress's, not the website's
$r = rest( '/aca/v1/chat', $good, function () use ( $plain ) { return new WP_REST_Response( array( 'reply' => 'Hi again', 'lead_id' => public_id( $plain ) ) ); } );
check( 'lead WordPress already emailed: answer says wordpress', 'wordpress' === ( $r->headers['X-Kosick-Lead-Handoff'] ?? '' ) );

// No lead in the answer
$r = rest( '/aca/v1/chat', $good, function () { return new WP_REST_Response( array( 'reply' => 'Hello' ) ); } );
check( 'answer without a lead: accepted', 'accepted' === ( $r->headers['X-Kosick-Lead-Handoff'] ?? '' ) );

// The flag does not leak into the next request
$GLOBALS['mail_sent'] = array();
wp_mail( 'info@kosick.com', '[Kosick Communications] New chat lead: Cron', 'b' );
check( 'after the request: lead emails are sent again', count( $GLOBALS['mail_sent'] ) === 1 );

// Form lead with the handoff
$GLOBALS['mail_sent'] = array();
rest( '/aca/v1/lead/', $good, function () use ( &$form ) { $form = aca_create_lead( 'Formy', 'form' ); return new WP_REST_Response( array( 'leadId' => $form, 'lead_id' => public_id( $form ) ) ); } );
check( 'form lead with handoff: not emailed by WordPress', count( $GLOBALS['mail_sent'] ) === 0 );

// Recovery routes
$perm = $GLOBALS['routes']['/kc-lead-handoff/v1/leads']['permission_callback'];
check( 'leads route refuses without the secret', false === call_user_func( $perm, new WP_REST_Request( '/kc-lead-handoff/v1/leads' ) ) );
check( 'leads route accepts the secret', true === call_user_func( $perm, new WP_REST_Request( '/kc-lead-handoff/v1/leads', $good ) ) );
$list = KC_Lead_Handoff::list_leads( new WP_REST_Request( '/kc-lead-handoff/v1/leads', $good, array( 'older_than' => 180, 'days' => 7 ) ) );
$ids  = array_column( $list->data['leads'], 'wp_post_id' );
check( 'leads route lists only handed-over leads', in_array( $handed, $ids, true ) && in_array( $form, $ids, true ) && ! in_array( $plain, $ids, true ) );
$sarah = $list->data['leads'][ array_search( $handed, $ids, true ) ];
check( 'listed lead carries details', 'Sarah' === $sarah['name'] && 'sarah@example.com' === $sarah['email'] && 'conversation' === $sarah['mode'] && public_id( $handed ) === $sarah['lead_id'] );
check( 'listed lead carries the transcript', array( array( 'role' => 'user', 'content' => "Hi, I'm Sarah" ), array( 'role' => 'assistant', 'content' => 'Thanks!' ) ) === $sarah['transcript'] );
check( 'form lead listed as form', 'form' === $list->data['leads'][ array_search( $form, $ids, true ) ]['mode'] );
$listed = $list->data['leads'][ array_search( $form, $ids, true ) ];
check( 'created_gmt is the UTC post date, not shifted by the site timezone', strtotime( $listed['created_gmt'] ) === strtotime( $GLOBALS['posts'][ $form ]->post_date_gmt . ' UTC' ) );
$GLOBALS['posts'][ $form ]->post_date_gmt = gmdate( 'Y-m-d H:i:s', time() - 30 );
$list = KC_Lead_Handoff::list_leads( new WP_REST_Request( '/kc-lead-handoff/v1/leads', $good, array( 'older_than' => 180, 'days' => 7 ) ) );
check( 'leads younger than older_than are left to the live request', ! in_array( $form, array_column( $list->data['leads'], 'wp_post_id' ), true ) );

$r = KC_Lead_Handoff::mark_notified( new WP_REST_Request( '/x', $good, array(), array( 'lead_id' => public_id( $handed ), 'email_id' => '4ef9a417-02e9-4d39-ad75-9611e0fcc33c' ) ) );
check( 'notified: recorded for a handed-over lead', 200 === $r->status && '4ef9a417-02e9-4d39-ad75-9611e0fcc33c' === get_post_meta( $handed, '_kc_website_email' ) );
$r = KC_Lead_Handoff::mark_notified( new WP_REST_Request( '/x', $good, array(), array( 'lead_id' => public_id( $plain ), 'email_id' => 'abc' ) ) );
check( 'notified: refused for a lead WordPress emailed', 404 === $r->status );
$r = KC_Lead_Handoff::mark_notified( new WP_REST_Request( '/x', $good, array(), array( 'lead_id' => "wp-$form", 'email_id' => 'bad id!' ) ) );
check( 'notified: refuses a malformed email id', 400 === $r->status );
$r = KC_Lead_Handoff::mark_notified( new WP_REST_Request( '/x', $good, array(), array( 'lead_id' => "wp-$form", 'email_id' => 'abc-123' ) ) );
check( 'notified: accepts wp-<post id>', 200 === $r->status );
$list = KC_Lead_Handoff::list_leads( new WP_REST_Request( '/kc-lead-handoff/v1/leads', $good, array( 'older_than' => 0, 'days' => 7 ) ) );
$listed = $list->data['leads'][ array_search( $handed, array_column( $list->data['leads'], 'wp_post_id' ), true ) ];
check( 'listed lead carries the website email id', '4ef9a417-02e9-4d39-ad75-9611e0fcc33c' === $listed['website_email_id'] );

// Environments: a Preview test's leads are never listed for production
$GLOBALS['mail_sent'] = array();
rest( '/aca/v1/chat', $good + array( 'X-Kosick-Lead-Handoff-Env' => 'preview' ), function () use ( &$preview ) { $preview = aca_create_lead( 'Previewtest' ); return new WP_REST_Response( array( 'lead_id' => public_id( $preview ) ) ); } );
check( 'preview handoff: WordPress does not email the lead either', count( $GLOBALS['mail_sent'] ) === 0 );
check( 'preview handoff: lead marked preview', 'preview' === get_post_meta( $preview, '_kc_handoff_env' ) );
check( 'production handoff without the env header: marked production', 'production' === get_post_meta( $handed, '_kc_handoff_env' ) );
rest( '/aca/v1/chat', $good + array( 'X-Kosick-Lead-Handoff-Env' => 'staging-or-anything' ), function () use ( &$odd ) { $odd = aca_create_lead( 'Oddenv' ); return new WP_REST_Response( array( 'lead_id' => public_id( $odd ) ) ); } );
check( 'an unknown env value counts as production', 'production' === get_post_meta( $odd, '_kc_handoff_env' ) );
$prod_list    = array_column( KC_Lead_Handoff::list_leads( new WP_REST_Request( '/l', $good, array( 'older_than' => 0, 'days' => 7, 'env' => 'production' ) ) )->data['leads'], 'wp_post_id' );
$preview_list = KC_Lead_Handoff::list_leads( new WP_REST_Request( '/l', $good, array( 'older_than' => 0, 'days' => 7, 'env' => 'preview' ) ) )->data['leads'];
check( 'production list excludes the preview lead', ! in_array( $preview, $prod_list, true ) && in_array( $handed, $prod_list, true ) );
check( 'preview list has only the preview lead', array( $preview ) === array_column( $preview_list, 'wp_post_id' ) && 'preview' === $preview_list[0]['env'] );
unset( $GLOBALS['meta'][ $handed ]['_kc_handoff_env'] );
$prod_list = array_column( KC_Lead_Handoff::list_leads( new WP_REST_Request( '/l', $good, array( 'older_than' => 0, 'days' => 7 ) ) )->data['leads'], 'wp_post_id' );
check( 'a lead without an env (or no env asked) counts as production', in_array( $handed, $prod_list, true ) );

// Settings
update_option( 'kc_lead_handoff_secret', $secret );
$GLOBALS['settings_errors'] = array();
function add_settings_error( ...$a ) { $GLOBALS['settings_errors'][] = $a; }
check( 'settings: empty keeps the secret', $secret === KC_Lead_Handoff::sanitize_secret( '' ) );
check( 'settings: short secret refused', $secret === KC_Lead_Handoff::sanitize_secret( 'short' ) && count( $GLOBALS['settings_errors'] ) === 1 );
check( 'settings: new secret saved', str_repeat( 'z', 40 ) === KC_Lead_Handoff::sanitize_secret( '  ' . str_repeat( 'z', 40 ) . ' ' ) );
update_option( 'kc_lead_handoff_secret', 'tooshort' );
check( 'a secret under 32 characters never matches', ! KC_Lead_Handoff::secret_matches( 'tooshort' ) );

echo $failures ? "\n$failures failed\n" : "\nall passed\n";
exit( $failures ? 1 : 0 );
